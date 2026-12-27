/**
The observational measures Playtesting reports (measurement contract §2),
computed by deterministic code from persisted episodes and never by a model.

Each measure carries its numerator, denominator and unit, and counts the
episodes whose facts were not recorded. A measure whose opportunity never
occurred is `unobserved`, never zero. The unit of independent variation is
the episode: inputs and page events inside one episode are exposures, so a
measure over them names that unit instead of pretending to count episodes.
*/
import { compareStrings } from "../shared/sorting.ts";
import type { PlaytestEpisode } from "./artifacts.ts";
import type { PlaytestEpisodeToolRefusal } from "./episode-schema.ts";
import { PLAYTEST_PLAYER_FOCUS_OUTCOMES } from "./player-debrief.ts";

export const PLAYTEST_OBSERVATIONAL_MEASURES_VERSION = "autodev-playtest-observational-measures-v1" as const;

export const PLAYTEST_MEASURE_FAMILIES = ["launch", "stability", "interaction", "progress", "expectation", "cost-and-time"] as const;
export type PlaytestMeasureFamily = (typeof PLAYTEST_MEASURE_FAMILIES)[number];

/**
What a measure's denominator counts.
*/
export const PLAYTEST_MEASURE_DENOMINATOR_UNITS = ["episodes", "inputs", "episode-hours"] as const;
export type PlaytestMeasureDenominatorUnit = (typeof PLAYTEST_MEASURE_DENOMINATOR_UNITS)[number];

/**
What a measure's numerator counts.
*/
export const PLAYTEST_MEASURE_NUMERATOR_UNITS = ["episodes", "attempts", "inputs", "events", "expectations", "usd-cents", "milliseconds"] as const;
export type PlaytestMeasureNumeratorUnit = (typeof PLAYTEST_MEASURE_NUMERATOR_UNITS)[number];

export interface PlaytestObservationalMeasure {
    readonly measureId: string;
    readonly family: PlaytestMeasureFamily;
    readonly label: string;
    readonly numeratorUnit: PlaytestMeasureNumeratorUnit;
    readonly denominatorUnit: PlaytestMeasureDenominatorUnit;
    /**
  Null exactly when the measure is unobserved.
  */
    readonly numerator: number | null;
    readonly denominator: number | null;
    /**
  Episodes that had the opportunity but whose facts were not recorded.
  */
    readonly missingEpisodes: number;
    readonly status: "observed" | "unobserved";
    /**
  Why an unobserved measure has no value; null when it is observed.
  */
    readonly unobservedReason: string | null;
}

export interface PlaytestObservationalMeasures {
    readonly version: typeof PLAYTEST_OBSERVATIONAL_MEASURES_VERSION;
    /**
  Every episode the measures were computed over, latest revision of each.
  */
    readonly episodes: number;
    readonly measures: readonly PlaytestObservationalMeasure[];
}

const MS_PER_HOUR = 3_600_000;
const NO_OPPORTUNITY = "No episode had the opportunity.";
const STUCK_TERMINATIONS = new Set(["no-progress", "loop-guard"]);
const BUDGET_TERMINATIONS = new Set(["step-limit", "usage-budget"]);
const SETUP_REFUSAL: PlaytestEpisodeToolRefusal = "auth-or-setup-required";

type MeasureFacts = Pick<PlaytestObservationalMeasure, "measureId" | "family" | "label" | "numeratorUnit" | "denominatorUnit">;

function measure(facts: MeasureFacts, numerator: number, denominator: number, missingEpisodes: number): PlaytestObservationalMeasure {
    if (denominator <= 0) return unobserved(facts, NO_OPPORTUNITY, missingEpisodes);
    return { ...facts, numerator, denominator, missingEpisodes, status: "observed", unobservedReason: null };
}

function unobserved(facts: MeasureFacts, reason: string, missingEpisodes = 0): PlaytestObservationalMeasure {
    return { ...facts, numerator: null, denominator: null, missingEpisodes, status: "unobserved", unobservedReason: reason };
}

function episodeShare(
    facts: Omit<MeasureFacts, "numeratorUnit" | "denominatorUnit">,
    population: readonly PlaytestEpisode[],
    missingEpisodes: number,
    isMatch: (episode: PlaytestEpisode) => boolean
): PlaytestObservationalMeasure {
    return measure(
        { ...facts, numeratorUnit: "episodes", denominatorUnit: "episodes" },
        population.filter((episode) => isMatch(episode)).length,
        population.length,
        missingEpisodes
    );
}

function sum(values: readonly number[]): number {
    return values.reduce((total, value) => total + value, 0);
}

/**
Episodes that ran: Runtime started them, whatever ended them.
*/
function hasRun(episode: PlaytestEpisode): boolean {
    return episode.status !== "assigned" && episode.startedAt !== null;
}

function launchMeasures(episodes: readonly PlaytestEpisode[]): PlaytestObservationalMeasure[] {
    // Runtime launches only a snapshot; a URL source was already being served.
    const launched = episodes.filter((episode) => hasRun(episode) && episode.launchSource.kind !== "url");
    const withReceipt = launched.filter((episode) => episode.launchReceipt !== null);
    const missing = launched.length - withReceipt.length;
    const ready = withReceipt.filter((episode) => episode.launchReceipt?.result === "ready");
    const readyKind = (episode: PlaytestEpisode) =>
        episode.launchReceipt?.attempts.find((attempt) => attempt.result.status === "ready")?.considered.candidate.kind ?? null;
    const kinds = new Set(ready.map((episode) => readyKind(episode)).filter((kind) => kind !== null));
    return [
        episodeShare(
            { measureId: "launch.ready", family: "launch", label: "Episodes whose game reached ready" },
            withReceipt,
            missing,
            (episode) => episode.launchReceipt?.result === "ready"
        ),
        measure(
            {
                measureId: "launch.attempts",
                family: "launch",
                label: "Launch attempts per episode",
                numeratorUnit: "attempts",
                denominatorUnit: "episodes"
            },
            sum(withReceipt.map((episode) => episode.launchReceipt?.attempts.length ?? 0)),
            withReceipt.length,
            missing
        ),
        episodeShare(
            { measureId: "launch.install-or-build-failed", family: "launch", label: "Episodes with a failed install or build" },
            withReceipt,
            missing,
            (episode) =>
                episode.launchReceipt?.attempts.some((attempt) =>
                    attempt.steps.some((step) => step.kind !== "serve" && step.outcome !== "succeeded" && step.outcome !== "running")
                ) ?? false
        ),
        ...[...kinds]
            .toSorted((first, second) => compareStrings(first, second))
            .map((kind) =>
                episodeShare(
                    { measureId: `launch.kind.${kind}`, family: "launch", label: `Ready episodes launched by ${kind}` },
                    ready,
                    0,
                    (episode) => readyKind(episode) === kind
                )
            )
    ];
}

function stabilityMeasures(episodes: readonly PlaytestEpisode[]): PlaytestObservationalMeasure[] {
    const started = episodes.filter((episode) => hasRun(episode));
    const observed = started.filter((episode) => episode.pageSignals !== null);
    // An episode that never opened the game's page had no opportunity; one
    // that ran without recording page signals is missing, never stable.
    const missing = started.filter((episode) => episode.pageSignals === null && episode.toolCounts === null).length;
    const signals = observed.map((episode) => episode.pageSignals).filter((value) => value !== null);
    const events = sum(signals.map((value) => value.pageErrors.count + value.consoleErrors.count + value.failedRequests.count));
    const hours = sum(signals.map((value) => value.observedMs)) / MS_PER_HOUR;
    return [
        episodeShare(
            { measureId: "stability.page-error", family: "stability", label: "Episodes with an uncaught page error" },
            observed,
            missing,
            (episode) => (episode.pageSignals?.pageErrors.count ?? 0) > 0
        ),
        episodeShare(
            { measureId: "stability.console-error", family: "stability", label: "Episodes with a console error" },
            observed,
            missing,
            (episode) => (episode.pageSignals?.consoleErrors.count ?? 0) > 0
        ),
        episodeShare(
            { measureId: "stability.failed-request", family: "stability", label: "Episodes with a failed asset or request" },
            observed,
            missing,
            (episode) => (episode.pageSignals?.failedRequests.count ?? 0) > 0
        ),
        measure(
            {
                measureId: "stability.events-per-hour",
                family: "stability",
                label: "Page errors, console errors and failed requests per episode-hour of play",
                numeratorUnit: "events",
                denominatorUnit: "episode-hours"
            },
            events,
            hours,
            missing
        )
    ];
}

function interactionMeasures(episodes: readonly PlaytestEpisode[]): PlaytestObservationalMeasure[] {
    const started = episodes.filter((episode) => hasRun(episode));
    const counted = started.map((episode) => episode.toolCounts?.inputs).filter((value) => value !== undefined && value !== null);
    const missing = started.length - counted.length;
    const attempted = sum(counted.map((inputs) => inputs.attempted));
    const share = (measureId: string, label: string, numerator: number, denominator: number) =>
        measure({ measureId, family: "interaction", label, numeratorUnit: "inputs", denominatorUnit: "inputs" }, numerator, denominator, missing);
    return [
        share("interaction.admitted", "Inputs admitted and delivered", sum(counted.map((inputs) => inputs.admitted)), attempted),
        share("interaction.refused", "Inputs refused before reaching the game", sum(counted.map((inputs) => inputs.refused)), attempted),
        share("interaction.unacknowledged", "Inputs admitted but not delivered", sum(counted.map((inputs) => inputs.unacknowledged)), attempted),
        // An input without both frames has no observable change to judge; it
        // leaves the denominator rather than counting as a change or none.
        share(
            "interaction.no-observable-change",
            "Delivered inputs whose screen did not change",
            sum(counted.map((inputs) => inputs.unchanged)),
            sum(counted.map((inputs) => inputs.admitted - inputs.changeUnknown))
        )
    ];
}

function progressMeasures(episodes: readonly PlaytestEpisode[]): PlaytestObservationalMeasure[] {
    const ended = episodes.filter((episode) => hasRun(episode) && episode.status !== "started");
    const counted = ended.filter((episode) => episode.toolCounts !== null);
    const debriefed = ended.filter((episode) => episode.playerDebrief.status === "complete");
    const focusOutcome = (episode: PlaytestEpisode) =>
        episode.playerDebrief.status === "complete" ? episode.playerDebrief.focusInterpretation.outcome : null;
    return [
        episodeShare({ measureId: "progress.stuck", family: "progress", label: "Episodes that ended stuck" }, ended, 0, (episode) =>
            STUCK_TERMINATIONS.has(episode.termination.reason)
        ),
        episodeShare(
            { measureId: "progress.blocked-by-setup", family: "progress", label: "Episodes blocked by sign-in or setup" },
            counted,
            ended.length - counted.length,
            (episode) => episode.toolCounts?.refusals.some((entry) => entry.refusal === SETUP_REFUSAL) ?? false
        ),
        episodeShare({ measureId: "progress.out-of-budget", family: "progress", label: "Episodes that ran out of budget" }, ended, 0, (episode) =>
            BUDGET_TERMINATIONS.has(episode.termination.reason)
        ),
        ...PLAYTEST_PLAYER_FOCUS_OUTCOMES.map((outcome) =>
            episodeShare(
                { measureId: `progress.focus.${outcome}`, family: "progress", label: `Episodes whose player reported the focus ${outcome}` },
                debriefed,
                ended.length - debriefed.length,
                (episode) => focusOutcome(episode) === outcome
            )
        )
    ];
}

function timeMeasure(measureId: string, label: string): MeasureFacts {
    return { measureId, family: "cost-and-time", label, numeratorUnit: "milliseconds", denominatorUnit: "episodes" };
}

function costAndTimeMeasures(episodes: readonly PlaytestEpisode[]): PlaytestObservationalMeasure[] {
    const ended = episodes.filter((episode) => hasRun(episode) && episode.completedAt !== null);
    const wall = ended.map((episode) => Date.parse(episode.completedAt ?? "") - Date.parse(episode.startedAt ?? ""));
    const native = ended.map((episode) => episode.nativeDurationMs).filter((value) => value !== null);
    return [
        unobserved(
            {
                measureId: "cost.model",
                family: "cost-and-time",
                label: "Model cost per episode",
                numeratorUnit: "usd-cents",
                denominatorUnit: "episodes"
            },
            "Routing telemetry is not joined to episodes."
        ),
        measure(timeMeasure("time.wall", "Wall time per episode"), sum(wall), wall.length, 0),
        measure(timeMeasure("time.native-play", "Native play time per episode"), sum(native), native.length, ended.length - native.length)
    ];
}

/**
The latest revision of each episode, in episode-id order.
*/
function latestRevisions(episodes: readonly PlaytestEpisode[]): PlaytestEpisode[] {
    const latest = new Map<string, PlaytestEpisode>();
    for (const episode of episodes) {
        const current = latest.get(episode.episodeId);
        if (current === undefined || current.revision < episode.revision) latest.set(episode.episodeId, episode);
    }
    return latest
        .values()
        .toArray()
        .toSorted((first, second) => compareStrings(first.episodeId, second.episodeId));
}

/**
The measures over a set of episodes. Several revisions of one episode count
once, as their latest.
*/
export function computePlaytestObservationalMeasures(records: readonly PlaytestEpisode[]): PlaytestObservationalMeasures {
    const episodes = latestRevisions(records);
    return {
        version: PLAYTEST_OBSERVATIONAL_MEASURES_VERSION,
        episodes: episodes.length,
        measures: [
            ...launchMeasures(episodes),
            ...stabilityMeasures(episodes),
            ...interactionMeasures(episodes),
            ...progressMeasures(episodes),
            unobserved(
                {
                    measureId: "expectation.accuracy",
                    family: "expectation",
                    label: "Expectations whose recorded consequence matched",
                    numeratorUnit: "events",
                    denominatorUnit: "episodes"
                },
                "No deterministic check compares a player's expectation with the consequence that followed it."
            ),
            ...costAndTimeMeasures(episodes)
        ]
    };
}

const OBSERVATIONAL_MEASURE_KEYS = [
    "measureId",
    "family",
    "label",
    "numeratorUnit",
    "denominatorUnit",
    "numerator",
    "denominator",
    "missingEpisodes",
    "status",
    "unobservedReason"
] as const;

function isMeasureCount(value: unknown): boolean {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isObservationalMeasure(value: unknown): boolean {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== OBSERVATIONAL_MEASURE_KEYS.length || OBSERVATIONAL_MEASURE_KEYS.some((key) => !Object.hasOwn(record, key)))
        return false;
    const isObserved = record.status === "observed";
    return (
        typeof record.measureId === "string" &&
        record.measureId.length > 0 &&
        PLAYTEST_MEASURE_FAMILIES.includes(record.family as PlaytestMeasureFamily) &&
        typeof record.label === "string" &&
        PLAYTEST_MEASURE_NUMERATOR_UNITS.includes(record.numeratorUnit as PlaytestMeasureNumeratorUnit) &&
        PLAYTEST_MEASURE_DENOMINATOR_UNITS.includes(record.denominatorUnit as PlaytestMeasureDenominatorUnit) &&
        Number.isSafeInteger(record.missingEpisodes) &&
        (record.missingEpisodes as number) >= 0 &&
        (isObserved
            ? isMeasureCount(record.numerator) &&
              isMeasureCount(record.denominator) &&
              (record.denominator as number) > 0 &&
              record.unobservedReason === null
            : record.status === "unobserved" &&
              record.numerator === null &&
              record.denominator === null &&
              typeof record.unobservedReason === "string" &&
              record.unobservedReason.length > 0)
    );
}

/**
Check a stored or delivered measures record: the current version, a count of
episodes, and each measure's value present exactly when it was observed.
*/
export function assertPlaytestObservationalMeasures(value: unknown): asserts value is PlaytestObservationalMeasures {
    if (
        typeof value !== "object" ||
        value === null ||
        Object.keys(value).length !== 3 ||
        (value as { version?: unknown }).version !== PLAYTEST_OBSERVATIONAL_MEASURES_VERSION ||
        !Number.isSafeInteger((value as { episodes?: unknown }).episodes) ||
        (value as { episodes: number }).episodes < 0 ||
        !Array.isArray((value as { measures?: unknown }).measures) ||
        (value as { measures: readonly unknown[] }).measures.some((entry) => !isObservationalMeasure(entry))
    ) {
        throw new TypeError("Observational measures are malformed.");
    }
}

/**
One measure's value without the facts its id fixes (family, label and
units): what an analyst packet carries, so its byte budget goes to evidence.
*/
export type PlaytestObservationalMeasureValue = Pick<
    PlaytestObservationalMeasure,
    "measureId" | "numerator" | "denominator" | "missingEpisodes" | "status" | "unobservedReason"
>;

export interface PlaytestObservationalMeasureValues {
    readonly version: typeof PLAYTEST_OBSERVATIONAL_MEASURES_VERSION;
    readonly episodes: number;
    readonly values: readonly PlaytestObservationalMeasureValue[];
}

/**
The values of these measures, in their order.
*/
export function playtestObservationalMeasureValues(measures: PlaytestObservationalMeasures): PlaytestObservationalMeasureValues {
    return {
        version: measures.version,
        episodes: measures.episodes,
        values: measures.measures.map(({ measureId, numerator, denominator, missingEpisodes, status, unobservedReason }) => ({
            measureId,
            numerator,
            denominator,
            missingEpisodes,
            status,
            unobservedReason
        }))
    };
}

const MEASURE_VALUE_FACTS = {
    family: "launch",
    label: "value",
    numeratorUnit: "episodes",
    denominatorUnit: "episodes"
} as const satisfies Omit<MeasureFacts, "measureId">;

/**
Check measure values as {@link assertPlaytestObservationalMeasures} checks
the measures they came from.
*/
export function assertPlaytestObservationalMeasureValues(value: unknown): asserts value is PlaytestObservationalMeasureValues {
    if (
        typeof value !== "object" ||
        value === null ||
        Object.keys(value).length !== 3 ||
        !Array.isArray((value as { values?: unknown }).values) ||
        (value as { values: readonly unknown[] }).values.some(
            (entry) =>
                typeof entry !== "object" ||
                entry === null ||
                Object.keys(entry).length !== OBSERVATIONAL_MEASURE_KEYS.length - Object.keys(MEASURE_VALUE_FACTS).length ||
                Object.keys(MEASURE_VALUE_FACTS).some((key) => Object.hasOwn(entry, key)) ||
                !isObservationalMeasure({ ...entry, ...MEASURE_VALUE_FACTS })
        )
    ) {
        throw new TypeError("Observational measure values are malformed.");
    }
    const { version, episodes } = value as { version?: unknown; episodes?: unknown };
    assertPlaytestObservationalMeasures({ version, episodes, measures: [] });
}
