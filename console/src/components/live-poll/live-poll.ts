/**
The shared live poll.

Every surface that shows live state polls it the same way: the Runtime's
live projection, the MCP gateway's published observation, and whatever the
next live source turns out to be. One owner for that cadence, one owner for
the visibility rule, and one owner for the lifetime of a read.

**The cadence is the Console's live cadence.** Five seconds while the
operator is looking at the page. Three rules shape it, and each of them
answers a way the old full-route refresh went wrong.

**Hidden tabs do not poll.** A background tab is not read, so refreshing it
is work nobody asked for. The interval asks the visibility rule before it
reads anything.

**Becoming visible is a read in its own right.** The counts the operator
comes back to are as old as the moment they left, and the operator is about
to read them, so the page reads as soon as it is shown rather than waiting
out the remainder of the interval.

**Two reads never overlap.** A read of a live source can take seconds on a
loaded host, and an interval that started the next one regardless of
whether the last had answered queued reads instead of dropping them. A
tick that arrives while a read is still in flight is skipped: the next
tick reads again, and no two reads of the same source are ever outstanding
at once.

**Stopping the poll stops the read.** A surface that is left behind -- the
operator navigated to another live-count surface -- must not leave its
request running beside the new surface's. The poll owns a lifetime signal,
the read carries it, and stopping the poll aborts it. A read that answers
after the poll stopped publishes nothing: the surface it belonged to is
gone, and a value for a surface that no longer exists is not a value
anywhere.
*/

import { isRecord } from "@simulatorlife/autodev-core";

import { browserVisibilitySource, type VisibilitySource } from "../navigation/visibility.ts";

/**
The Console's live cadence.
*/
const LIVE_POLL_INTERVAL_MS = 5000;

/**
What the browser knows about a live source.

A failed read does not erase the last one. The retained values stay on
screen and are labelled stale, because a number the operator is looking at
is still the last thing that was true, and saying so is more useful than
blanking it -- but it must never be presented as current.
*/
export type LivePollReading<Projection> =
    | { readonly status: "pending" }
    | { readonly status: "observed"; readonly projection: Projection }
    | {
          readonly status: "stale";
          readonly projection: Projection;
          readonly code: string;
          readonly message: string;
      }
    | { readonly status: "unavailable"; readonly code: string; readonly message: string };

export type LiveProjectionResponse<Schema extends string, Projection> =
    | { readonly schema: Schema; readonly status: "ok"; readonly projection: Projection }
    | { readonly schema: Schema; readonly status: "not-configured"; readonly code: string; readonly message: string }
    | { readonly schema: Schema; readonly status: "unavailable"; readonly code: string; readonly message: string };

type LiveProjectionFailureStatus = "not-configured" | "unavailable";

/**
A live projection's response and failure lifecycle.

Sources provide their schema id and payload validator; this owner supplies the
same envelope construction, validation and stale-reading behavior for every
live projection.
*/
export interface LiveProjectionContract<Schema extends string, Projection> {
    readonly schema: Schema;
    observedResponse(projection: Projection): LiveProjectionResponse<Schema, Projection>;
    unavailableResponse(status: LiveProjectionFailureStatus, code: string, message: string): LiveProjectionResponse<Schema, Projection>;
    parseResponse(raw: unknown): LiveProjectionResponse<Schema, Projection> | null;
    unavailableReading(error: unknown, previous: LiveProjectionResponse<Schema, Projection> | undefined): LivePollReading<Projection>;
}

export function createLiveProjectionContract<const Schema extends string, Projection>(options: {
    readonly schema: Schema;
    readonly isProjection: (value: unknown) => value is Projection;
    readonly readFailureCode: string;
    readonly readFailureMessage: string;
}): LiveProjectionContract<Schema, Projection> {
    const unavailableResponse = (status: LiveProjectionFailureStatus, code: string, message: string): LiveProjectionResponse<Schema, Projection> => ({
        schema: options.schema,
        status,
        code,
        message
    });

    return {
        schema: options.schema,
        observedResponse: (projection) => ({ schema: options.schema, status: "ok", projection }),
        unavailableResponse,
        parseResponse(raw) {
            if (!isRecord(raw) || raw.schema !== options.schema) return null;
            if (raw.status === "ok") {
                return options.isProjection(raw.projection) ? { schema: options.schema, status: "ok", projection: raw.projection } : null;
            }
            if (
                (raw.status !== "not-configured" && raw.status !== "unavailable") ||
                typeof raw.code !== "string" ||
                typeof raw.message !== "string"
            ) {
                return null;
            }
            return {
                schema: options.schema,
                status: raw.status,
                code: raw.code,
                message: raw.message
            };
        },
        unavailableReading(error, previous) {
            const message = error instanceof Error ? error.message : options.readFailureMessage;
            return liveProjectionReading(unavailableResponse("unavailable", options.readFailureCode, message), previous);
        }
    };
}

/**
Convert a projection response to what the browser should show.

A failed response retains the last successful projection and marks it stale.
Without one, the reading is unavailable.
*/
export function liveProjectionReading<Schema extends string, Projection>(
    response: LiveProjectionResponse<Schema, Projection>,
    previous: LiveProjectionResponse<Schema, Projection> | undefined
): LivePollReading<Projection> {
    if (response.status === "ok") {
        return { status: "observed", projection: response.projection };
    }
    const retained = previous?.status === "ok" ? previous.projection : undefined;
    if (retained !== undefined) {
        return { status: "stale", projection: retained, code: response.code, message: response.message };
    }
    return { status: "unavailable", code: response.code, message: response.message };
}

/**
The event that asks every live poll on the page to read again now.

A mutation is the one moment a live source is known to have moved, and the
value that shows it should not wait out the interval. The canonical target
state asks for a revalidation after a mutation, and the five-second
cadence on its own would leave the count up to five seconds behind the
write that changed it.
*/
const LIVE_REVALIDATE_EVENT = "autodev:revalidate-live";

/**
Ask every live poll on the page to read again now.

The event is the boundary: the navigation owner knows that a write landed,
and the live polls know how to read again. Neither has to know about the
other.
*/
export function requestLiveRevalidation(target: EventTarget | undefined = (globalThis as { readonly window?: EventTarget }).window): void {
    target?.dispatchEvent(new Event(LIVE_REVALIDATE_EVENT));
}

export interface LivePollOptions<Answer, Reading extends { readonly status: string }> {
    /**
    The read to make. It answers with what the source said; it does not
    throw for a failed read, because a failed read is a state the surface
    renders rather than an error it crashes on.

    It is handed the poll's lifetime signal, and the read is expected to
    carry it: stopping the poll aborts the signal, and a read that does
    not carry it would keep a request running for a surface that is gone.
    */
    readonly read: (signal: AbortSignal) => Promise<Answer>;
    /**
    The reading an answer produces, given the last answer that was good
    enough to keep.
    */
    readonly reading: (answer: Answer, previous: Answer | undefined) => Reading;
    /**
    The reading a thrown read produces.
    */
    readonly failure: (error: unknown, previous: Answer | undefined) => Reading;
    readonly onReading: (reading: Reading) => void;
    readonly scheduler?: Pick<typeof globalThis, "setInterval" | "clearInterval"> | undefined;
    readonly timeoutScheduler?: Pick<typeof globalThis, "setTimeout" | "clearTimeout"> | undefined;
    readonly visibility?: VisibilitySource | undefined;
    readonly intervalMs?: number | undefined;
    /**
    Optional reading-dependent cadence for polls that back off or stop
    recurring on terminal readings. Returning `null` stops scheduled polling
    while keeping visibility-return and manual revalidation active.
    When omitted, the poll runs on the fixed `intervalMs` cadence.
    */
    readonly nextDelayMs?: ((reading: Reading, previousDelayMs: number | null) => number | null) | undefined;
    readonly initial?: Answer | undefined;
    readonly revalidationTarget?: EventTarget | undefined;
}

/**
The window's own revalidation signal, as a subscription.
*/
function subscribeToRevalidation(
    listener: () => void,
    target: EventTarget | undefined = (globalThis as { readonly window?: EventTarget }).window
): () => void {
    if (target === undefined) return () => {};
    target.addEventListener(LIVE_REVALIDATE_EVENT, listener);
    return () => {
        target.removeEventListener(LIVE_REVALIDATE_EVENT, listener);
    };
}

/**
Start polling a live source, and return the stop.
*/
export function startLivePoll<Answer, Reading extends { readonly status: string }>(options: LivePollOptions<Answer, Reading>): () => void {
    const scheduler = options.scheduler ?? globalThis;
    const timeoutScheduler = options.timeoutScheduler ?? globalThis;
    const visibility = options.visibility ?? browserVisibilitySource();
    const intervalMs = options.intervalMs ?? LIVE_POLL_INTERVAL_MS;
    const nextDelayMs = options.nextDelayMs;
    let isInFlight = false;
    let isStopped = false;
    let hasQueuedRevalidation = false;
    let currentDelayMs: number | null = null;
    let nextTimer: ReturnType<typeof setTimeout> | null = null;
    // The last answer worth keeping. A failed read does not replace it: the
    // retained value is the last thing that was true.
    let previous: Answer | undefined = options.initial;
    // The poll's own lifetime. Stopping the poll aborts it, which cancels
    // the read that is in flight.
    const lifetime = new AbortController();

    const clearScheduledRetry = (): void => {
        if (nextTimer === null) return;
        timeoutScheduler.clearTimeout(nextTimer);
        nextTimer = null;
    };

    const scheduleNextRead = (reading: Reading): void => {
        if (nextDelayMs === undefined || isStopped) return;
        clearScheduledRetry();
        const delay = nextDelayMs(reading, currentDelayMs);
        if (delay === null) {
            currentDelayMs = null;
            return;
        }
        currentDelayMs = delay;
        if (!visibility.isVisible()) return;
        nextTimer = timeoutScheduler.setTimeout(() => {
            nextTimer = null;
            poll();
        }, delay);
    };

    const publish = (answer: Answer): Reading => {
        const reading = options.reading(answer, previous);
        if (reading.status === "observed") previous = answer;
        options.onReading(reading);
        return reading;
    };

    const readOnce = async (): Promise<void> => {
        let settledReading: Reading | null = null;
        try {
            const answer = await options.read(lifetime.signal);
            if (isStopped) return;
            settledReading = publish(answer);
        } catch (error: unknown) {
            if (isStopped) return;
            settledReading = options.failure(error, previous);
            options.onReading(settledReading);
        } finally {
            isInFlight = false;
            if (hasQueuedRevalidation && !isStopped) {
                hasQueuedRevalidation = false;
                currentDelayMs = null;
                poll(true);
            } else if (settledReading !== null) {
                scheduleNextRead(settledReading);
            }
        }
    };

    const poll = (shouldRevalidate = false): void => {
        // One read at a time. A timer tick that lands while the last read is
        // outstanding is dropped; a mutation or return to a visible tab earns
        // one follow-up read as soon as the current one settles.
        if (isStopped || !visibility.isVisible()) return;
        if (isInFlight) {
            if (shouldRevalidate) hasQueuedRevalidation = true;
            return;
        }
        if (shouldRevalidate) {
            clearScheduledRetry();
            currentDelayMs = null;
        }
        isInFlight = true;
        void readOnce();
    };

    const intervalTimer = nextDelayMs === undefined ? scheduler.setInterval(() => poll(), intervalMs) : null;
    const stopWatchingVisibility = visibility.onVisible(() => poll(true));
    const stopWatchingRevalidation = subscribeToRevalidation(() => poll(true), options.revalidationTarget);
    poll();
    return () => {
        isStopped = true;
        hasQueuedRevalidation = false;
        currentDelayMs = null;
        // The read in flight is cancelled before the listeners are removed,
        // so the surface that is going away does not leave a request behind.
        lifetime.abort();
        clearScheduledRetry();
        if (intervalTimer !== null) scheduler.clearInterval(intervalTimer);
        stopWatchingVisibility();
        stopWatchingRevalidation();
    };
}
