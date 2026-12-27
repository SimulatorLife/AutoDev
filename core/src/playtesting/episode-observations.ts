/**
What Runtime itself observed of the page and of the inputs during one
episode, whether or not the player asked: the page's uncaught errors, its
console errors, its failed requests, and how each input the player sent was
admitted. These are the deterministic facts the observational measures
(measurement contract §2) and a reproduction's symptom are computed from;
nothing here is the player's own claim.
*/

import { z } from "zod";

import type { PlaytestEpisode } from "./artifacts.ts";
import type { PlaytestEpisodeToolRefusal } from "./episode-schema.ts";
import { PLAYTEST_LAUNCH_RESULTS, type PlaytestLaunchResult } from "./launch-receipt.ts";

export const PLAYTEST_PAGE_SIGNALS_SCHEMA = "autodev-playtest-page-signals-v1" as const;

/**
The most entries of one kind an episode keeps word for word. The count is
kept for every entry the page produced.
*/
export const PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT = 8;

/**
The longest text of one sampled entry, after redaction.
*/
export const PLAYTEST_PAGE_SIGNAL_TEXT_LIMIT = 500;

/**
One uncaught page error or console error, redacted and bounded.
*/
export interface PlaytestPageSignalEntry {
    readonly at: string;
    readonly type: string;
    readonly text: string;
}

/**
One request that failed or answered with an error status, without its query
or body.
*/
export interface PlaytestFailedRequestEntry {
    readonly at: string;
    readonly method: string;
    readonly url: string;
    readonly resourceType: string;
    readonly status: number | null;
}

export interface PlaytestPageSignalKind<Entry> {
    /**
  Every entry the page produced, including any the browser's bounded log
  had already dropped.
  */
    readonly count: number;
    /**
  The first entries, word for word, at most PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT.
  */
    readonly samples: readonly Entry[];
}

/**
The page's own signals over the time the episode browser was open. Null on
an episode when no browser was ever opened, so a stability measure has no
opportunity there: unobserved, never zero.
*/
export interface PlaytestPageSignals {
    readonly schema: typeof PLAYTEST_PAGE_SIGNALS_SCHEMA;
    readonly pageErrors: PlaytestPageSignalKind<PlaytestPageSignalEntry>;
    readonly consoleErrors: PlaytestPageSignalKind<PlaytestPageSignalEntry>;
    readonly failedRequests: PlaytestPageSignalKind<PlaytestFailedRequestEntry>;
    /**
  How long the episode browser was open, summed over every time it was.
  */
    readonly observedMs: number;
}

/**
How the inputs the player sent were handled. An input is a call of a tool
that sends the game pointer or keyboard input.
*/
export interface PlaytestEpisodeInputCounts {
    readonly attempted: number;
    /**
  Admitted and delivered to the page.
  */
    readonly admitted: number;
    /**
  Refused by an admission gate before reaching the page.
  */
    readonly refused: number;
    /**
  Admitted but not acknowledged: the delivery failed.
  */
    readonly unacknowledged: number;
    /**
  Admitted inputs whose frame after was identical to the frame before.
  */
    readonly unchanged: number;
    /**
  Admitted inputs without both frames, so whether anything changed is unknown.
  */
    readonly changeUnknown: number;
}

/**
What the episode's tool calls came to: how its inputs were handled, and how
many calls each refusal reason ended, for every tool.
*/
export interface PlaytestEpisodeToolCounts {
    readonly inputs: PlaytestEpisodeInputCounts;
    readonly refusals: readonly { readonly refusal: PlaytestEpisodeToolRefusal; readonly count: number }[];
}

const EMPTY_KIND = { count: 0, samples: [] } as const;

/**
No signal yet, from a browser that has been open for no time.
*/
export const EMPTY_PLAYTEST_PAGE_SIGNALS: PlaytestPageSignals = {
    schema: PLAYTEST_PAGE_SIGNALS_SCHEMA,
    pageErrors: EMPTY_KIND,
    consoleErrors: EMPTY_KIND,
    failedRequests: EMPTY_KIND,
    observedMs: 0
};

function mergedKind<Entry>(first: PlaytestPageSignalKind<Entry>, second: PlaytestPageSignalKind<Entry>): PlaytestPageSignalKind<Entry> {
    return { count: first.count + second.count, samples: [...first.samples, ...second.samples].slice(0, PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT) };
}

/**
The signals of two browser openings of one episode, in the order they were
open.
*/
export function mergePlaytestPageSignals(first: PlaytestPageSignals | null, second: PlaytestPageSignals): PlaytestPageSignals {
    if (first === null) return second;
    return {
        schema: PLAYTEST_PAGE_SIGNALS_SCHEMA,
        pageErrors: mergedKind(first.pageErrors, second.pageErrors),
        consoleErrors: mergedKind(first.consoleErrors, second.consoleErrors),
        failedRequests: mergedKind(first.failedRequests, second.failedRequests),
        observedMs: first.observedMs + second.observedMs
    };
}

/**
Add one entry to a signal kind: always counted, kept word for word while the
sample has room.
*/
export function withPlaytestPageSignalEntry<Entry>(kind: PlaytestPageSignalKind<Entry>, entry: Entry): PlaytestPageSignalKind<Entry> {
    return {
        count: kind.count + 1,
        samples: kind.samples.length < PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT ? [...kind.samples, entry] : kind.samples
    };
}

const countSchema = z.number().int().nonnegative();
const timestampSchema = z.iso.datetime();
const entryTextSchema = z.string().max(PLAYTEST_PAGE_SIGNAL_TEXT_LIMIT);

const pageEntrySchema = z.strictObject({ at: timestampSchema, type: entryTextSchema, text: entryTextSchema });
const failedRequestSchema = z.strictObject({
    at: timestampSchema,
    method: entryTextSchema,
    url: entryTextSchema,
    resourceType: entryTextSchema,
    status: z.number().int().min(100).max(599).nullable()
});

function signalKindSchema<Entry extends z.ZodType>(entry: Entry) {
    return z
        .strictObject({ count: countSchema, samples: z.array(entry).max(PLAYTEST_PAGE_SIGNAL_SAMPLE_LIMIT).readonly() })
        .refine((kind) => kind.samples.length <= kind.count, { error: "A signal cannot sample more entries than it counts." });
}

export const playtestPageSignalsSchema = z.strictObject({
    schema: z.literal(PLAYTEST_PAGE_SIGNALS_SCHEMA),
    pageErrors: signalKindSchema(pageEntrySchema),
    consoleErrors: signalKindSchema(pageEntrySchema),
    failedRequests: signalKindSchema(failedRequestSchema),
    observedMs: countSchema
}) as unknown as z.ZodType<PlaytestPageSignals>;

export const playtestEpisodeInputCountsSchema = z
    .strictObject({
        attempted: countSchema,
        admitted: countSchema,
        refused: countSchema,
        unacknowledged: countSchema,
        unchanged: countSchema,
        changeUnknown: countSchema
    })
    .refine(
        (counts) =>
            counts.admitted + counts.refused + counts.unacknowledged <= counts.attempted &&
            counts.unchanged + counts.changeUnknown <= counts.admitted,
        { error: "Input counts must partition the inputs attempted." }
    ) as unknown as z.ZodType<PlaytestEpisodeInputCounts>;

/**
Reproduction episodes (docs/playtesting-target-state.md, "Reproduction").

A suspected defect becomes reproducible only when a separate episode shows
the same symptom. Runtime replays the source episode's admitted inputs, in
order, against a fresh launch of the same snapshot, and records here what it
replayed, whether the launch conditions matched, and whether the symptom
appeared again. The symptom is one the source episode's own Runtime record
shows -- a page error, a console error, a failed request or a failed launch
-- never a model's description of one.
*/

export const PLAYTEST_REPRODUCTION_SCHEMA = "autodev-playtest-reproduction-v1" as const;

export type PlaytestReproductionSymptom =
    | { readonly kind: "page-error" | "console-error"; readonly text: string }
    | { readonly kind: "failed-request"; readonly method: string; readonly url: string; readonly status: number | null }
    | { readonly kind: "launch-failure"; readonly result: Exclude<PlaytestLaunchResult, "ready"> };

export const PLAYTEST_REPRODUCTION_CONDITIONS = ["matched", "changed"] as const;
export type PlaytestReproductionConditions = (typeof PLAYTEST_REPRODUCTION_CONDITIONS)[number];

export const PLAYTEST_REPRODUCTION_OUTCOMES = ["reproduced", "not-reproduced", "not-comparable"] as const;
export type PlaytestReproductionOutcome = (typeof PLAYTEST_REPRODUCTION_OUTCOMES)[number];

/**
What a reproduction episode replayed and what it showed.
*/
export interface PlaytestReproduction {
    readonly schema: typeof PLAYTEST_REPRODUCTION_SCHEMA;
    readonly source: { readonly batchId: string; readonly episodeId: string };
    readonly symptom: PlaytestReproductionSymptom;
    /**
  Whether this episode ran the source's snapshot (same content digest) or
  URL origin. Changed conditions make the outcome not comparable.
  */
    readonly conditions: PlaytestReproductionConditions;
    readonly outcome: PlaytestReproductionOutcome;
    /**
  Source calls replayed, and how many of them Runtime admitted again.
  */
    readonly replayedCalls: number;
    readonly admittedCalls: number;
}

const textSchema = z.string().min(1).max(500);

const LAUNCH_FAILURE_RESULTS = PLAYTEST_LAUNCH_RESULTS.filter((result) => result !== "ready") as [Exclude<PlaytestLaunchResult, "ready">];

export const playtestReproductionSymptomSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.enum(["page-error", "console-error"]), text: textSchema }),
    z.strictObject({ kind: z.literal("failed-request"), method: textSchema, url: textSchema, status: z.number().int().min(100).max(599).nullable() }),
    z.strictObject({
        kind: z.literal("launch-failure"),
        result: z.enum(LAUNCH_FAILURE_RESULTS)
    })
]) as unknown as z.ZodType<PlaytestReproductionSymptom>;

export const playtestReproductionSchema = z
    .strictObject({
        schema: z.literal(PLAYTEST_REPRODUCTION_SCHEMA),
        source: z.strictObject({ batchId: textSchema, episodeId: textSchema }),
        symptom: playtestReproductionSymptomSchema,
        conditions: z.enum(PLAYTEST_REPRODUCTION_CONDITIONS),
        outcome: z.enum(PLAYTEST_REPRODUCTION_OUTCOMES),
        replayedCalls: z.number().int().nonnegative(),
        admittedCalls: z.number().int().nonnegative()
    })
    .refine((record) => record.admittedCalls <= record.replayedCalls, { error: "A replay cannot admit more calls than it replayed." })
    .refine((record) => record.conditions === "matched" || record.outcome === "not-comparable", {
        error: "A reproduction under changed conditions is not comparable."
    }) as unknown as z.ZodType<PlaytestReproduction>;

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

/**
Whether a reproduction ran on the source's launch conditions: the same
snapshot source and the same snapshot content. A running URL attests no
build, so a reproduction of one never ran on matched conditions.
*/
export function playtestReproductionConditions(
    source: Pick<PlaytestEpisode, "launchSource" | "launchReceipt">,
    reproduction: Pick<PlaytestEpisode, "launchSource" | "launchReceipt">
): PlaytestReproductionConditions {
    // A running URL attests no build, so nothing shows it served the same game.
    if (source.launchSource.kind === "url" || source.launchSource.kind !== reproduction.launchSource.kind) return "changed";
    const sourceDigest = source.launchReceipt?.snapshot.contentDigest;
    return sourceDigest !== undefined && sourceDigest === reproduction.launchReceipt?.snapshot.contentDigest ? "matched" : "changed";
}

/**
The reproduction record of a finished reproduction episode.
*/
export function playtestReproductionOutcome(input: {
    readonly source: Pick<PlaytestEpisode, "batchId" | "episodeId" | "launchSource" | "launchReceipt">;
    readonly reproduction: Pick<PlaytestEpisode, "launchSource" | "launchReceipt" | "pageSignals">;
    readonly symptom: PlaytestReproductionSymptom;
    readonly replayedCalls: number;
    readonly admittedCalls: number;
}): PlaytestReproduction {
    const conditions = playtestReproductionConditions(input.source, input.reproduction);
    let outcome: PlaytestReproductionOutcome = "not-comparable";
    if (conditions === "matched") outcome = isPlaytestSymptomObserved(input.symptom, input.reproduction) ? "reproduced" : "not-reproduced";
    return {
        schema: PLAYTEST_REPRODUCTION_SCHEMA,
        source: { batchId: input.source.batchId, episodeId: input.source.episodeId },
        symptom: input.symptom,
        conditions,
        outcome,
        replayedCalls: input.replayedCalls,
        admittedCalls: input.admittedCalls
    };
}
