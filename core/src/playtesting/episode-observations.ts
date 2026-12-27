/**
What Runtime itself observed of the page and of the inputs during one
episode, whether or not the player asked: the page's uncaught errors, its
console errors, its failed requests, and how each input the player sent was
admitted. These are the deterministic facts the observational measures
(measurement contract §2) and a reproduction's symptom are computed from;
nothing here is the player's own claim.
*/

import { z } from "zod";

import type { PlaytestEpisodeToolRefusal } from "./episode-schema.ts";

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
