/**
The Runtime's live projection: the one read every live-count surface shares.

The Console used to keep a live-count surface current by asking the router
to re-render the whole route. Next.js 16.5.1 documents that request as
"Making a new request to the server, re-fetching data requests, and
re-rendering Server Components", so every five seconds the pages that carry
live counts re-read three to six no-store Control API sources -- the
Overview's fleet scan and its twenty-four hour Usage read among them -- and
a tick could overlap the tick before it on a loaded host.

None of that was needed for the counts. What the counts show is one Runtime
projection: the live agent-activity counts and the active-session scope.
This module is that projection's contract, shared by the server route that
reads it and by the browser that polls it.

The projection is one read of one Runtime operation. It is not a
summary the Console decides on: it carries the Runtime's own validated
answer, so a surface that shows a live value reads that value from the
Runtime's projection rather than from a second opinion about it. What the
Console adds is the active-session scope, which it derives by the same
rule the Usage scope uses so that one live session is never counted two
ways.
*/

import type { ControlApiLiveAgentCounts, ControlApiRuntimeResponse, UsageActiveSessions } from "@simulatorlife/autodev-core";

import { type LivePollReading } from "../live-poll/live-poll.ts";

/**
The schema the Console's own live projection publishes.

It is the Console's contract rather than the Runtime's: the Runtime
publishes `autodev-control-runtime-v3`, and this is what the Console
projects out of it for the surfaces that only need the live counts.
*/
export const RUNTIME_LIVE_PROJECTION_SCHEMA_ID = "autodev-console-runtime-live-projection-v1";

/**
The same-origin endpoint the browser polls for the projection.
*/
export const RUNTIME_LIVE_PROJECTION_ENDPOINT = "/api/runtime/live-projection";

/**
The live state the Runtime published, projected for the surfaces that show
live counts.
*/
export interface RuntimeLiveProjection {
    readonly schema: typeof RUNTIME_LIVE_PROJECTION_SCHEMA_ID;
    /**
    When the Console read the Runtime.
    */
    readonly observedAt: string;
    /**
    The Runtime's own validated projection.

    The whole of it, and not a hand-picked subset of it: a surface that
    shows a live value must be able to read that value from the Runtime's
    own projection rather than from a second opinion about it. The
    Console's job here is to carry the Runtime's answer, not to decide
    which parts of it count.
    */
    readonly runtime: ControlApiRuntimeResponse;
    /**
    The active-session scope, projected by the same rule the Usage scope
    uses so that one live session is never counted two ways.
    */
    readonly activeSessions: UsageActiveSessions;
}

/**
What the endpoint answers.

The three outcomes are the three the read can have, and they are kept apart
because they are different facts: the projection was read, the Control API
credential is not configured, or the read could not be made.
*/
export type RuntimeLiveProjectionResponse =
    | {
          readonly schema: typeof RUNTIME_LIVE_PROJECTION_SCHEMA_ID;
          readonly status: "ok";
          readonly projection: RuntimeLiveProjection;
      }
    | {
          readonly schema: typeof RUNTIME_LIVE_PROJECTION_SCHEMA_ID;
          readonly status: "not-configured";
          readonly code: string;
          readonly message: string;
      }
    | {
          readonly schema: typeof RUNTIME_LIVE_PROJECTION_SCHEMA_ID;
          readonly status: "unavailable";
          readonly code: string;
          readonly message: string;
      };

/**
What the browser knows about the projection.

A failed read does not erase the last one. The retained values stay on
screen and are labelled stale, because a number the operator is looking at
is still the last thing that was true, and saying so is more useful than
blanking it -- but it must never be presented as current.
*/
export type RuntimeLiveProjectionReading = LivePollReading<RuntimeLiveProjection>;

/**
The answer a failed read produces.
*/
export function runtimeLiveUnavailableResponse(code: string, message: string): RuntimeLiveProjectionResponse {
    return { schema: RUNTIME_LIVE_PROJECTION_SCHEMA_ID, status: "unavailable", code, message };
}

/**
The reading a thrown read produces.
*/
export function runtimeLiveUnavailableReading(error: unknown, previous: RuntimeLiveProjectionResponse | undefined): RuntimeLiveProjectionReading {
    return runtimeLiveReading(
        {
            schema: RUNTIME_LIVE_PROJECTION_SCHEMA_ID,
            status: "unavailable",
            code: "autodev_runtime_live_projection_read_failed",
            message: error instanceof Error ? error.message : "The live projection could not be read."
        },
        previous
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function isLiveAgentCounts(value: unknown): value is ControlApiLiveAgentCounts {
    if (!isRecord(value) || typeof value.count !== "number" || !Number.isFinite(value.count)) return false;
    return ["byRole", "byProvider", "byModel", "byWorkspace"].every((dimension) => {
        const counts = value[dimension];
        if (!isRecord(counts)) return false;
        return Object.values(counts).every((count) => typeof count === "number" && Number.isFinite(count));
    });
}

function isRuntimeProjection(value: unknown): value is ControlApiRuntimeResponse {
    if (
        !isRecord(value) ||
        typeof value.routerInstanceId !== "string" ||
        !isRecord(value.lifecycle) ||
        typeof value.lifecycle.state !== "string" ||
        typeof value.inFlightRequestCount !== "number" ||
        !isRecord(value.concurrency)
    ) {
        return false;
    }
    return value.liveAgents === null || isLiveAgentCounts(value.liveAgents);
}

function isActiveSessions(value: unknown): value is UsageActiveSessions {
    if (!isRecord(value)) return false;
    return (
        typeof value.schema === "string" &&
        (value.activeSessions === null || typeof value.activeSessions === "number") &&
        (value.identifiedSessionCount === null || typeof value.identifiedSessionCount === "number") &&
        (value.activeSubagentThreads === null || typeof value.activeSubagentThreads === "number") &&
        (value.inFlightRequests === null || typeof value.inFlightRequests === "number")
    );
}

/**
Whether a body is a projection this Console can read.

The endpoint's body crosses the same-origin boundary as any other response
the browser parses, so it is checked rather than cast: a body the Console
cannot read is a failed read, not an empty observation.
*/
function isRuntimeLiveProjection(value: unknown): value is RuntimeLiveProjection {
    if (
        !isRecord(value) ||
        value.schema !== RUNTIME_LIVE_PROJECTION_SCHEMA_ID ||
        typeof value.observedAt !== "string" ||
        value.observedAt.length === 0 ||
        !isRuntimeProjection(value.runtime)
    ) {
        return false;
    }
    return isActiveSessions(value.activeSessions);
}

/**
Read the endpoint's body as an answer, or `null` when it is not one.
*/
export function parseRuntimeLiveProjectionResponse(raw: unknown): RuntimeLiveProjectionResponse | null {
    if (!isRecord(raw) || raw.schema !== RUNTIME_LIVE_PROJECTION_SCHEMA_ID) return null;
    if (raw.status === "ok") {
        return isRuntimeLiveProjection(raw.projection)
            ? { schema: RUNTIME_LIVE_PROJECTION_SCHEMA_ID, status: "ok", projection: raw.projection }
            : null;
    }
    if (raw.status !== "not-configured" && raw.status !== "unavailable") return null;
    if (typeof raw.code !== "string" || typeof raw.message !== "string") return null;
    return {
        schema: RUNTIME_LIVE_PROJECTION_SCHEMA_ID,
        status: raw.status,
        code: raw.code,
        message: raw.message
    };
}

/**
The reading an answer produces, given the last answer that was good enough
to keep.

A failure keeps the last projection and marks it stale. A failure with no
projection to keep is unavailable: there is nothing to show, and nothing
shown as a measurement.
*/
export function runtimeLiveReading(
    response: RuntimeLiveProjectionResponse,
    previous: RuntimeLiveProjectionResponse | undefined
): RuntimeLiveProjectionReading {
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
The live counts a reading carries, or `undefined` when the reading has
none to carry.

`undefined` and `null` are different facts here: `null` is an observed
Runtime with no live-agent source, and `undefined` is a reading that has
not answered yet. A surface that has a server-rendered value falls back to
it only for the second.
*/
export function runtimeLiveCounts(reading: RuntimeLiveProjectionReading | null | undefined): ControlApiLiveAgentCounts | null | undefined {
    const hasProjection = reading !== null && reading !== undefined && (reading.status === "observed" || reading.status === "stale");
    return hasProjection ? reading.projection.runtime.liveAgents : undefined;
}

/**
The projection a server read of the Runtime becomes.

The Console's projection is the Runtime's own validated projection plus
the observation moment the Console read it at, so a surface that shows a
live value reads that value from the Runtime's answer rather than from a
second opinion about it.
*/
export function runtimeLiveProjectionFromRead(read: {
    readonly observedAt: string;
    readonly runtime: ControlApiRuntimeResponse;
    readonly activeSessions: UsageActiveSessions;
}): RuntimeLiveProjection {
    return {
        schema: RUNTIME_LIVE_PROJECTION_SCHEMA_ID,
        observedAt: read.observedAt,
        runtime: read.runtime,
        activeSessions: read.activeSessions
    };
}

/**
The active-session scope, as the reading carries it, or `undefined` when
the reading has none to carry.
*/
export function runtimeLiveActiveSessions(reading: RuntimeLiveProjectionReading | null | undefined): UsageActiveSessions | undefined {
    const hasProjection = reading !== null && reading !== undefined && (reading.status === "observed" || reading.status === "stale");
    return hasProjection ? reading.projection.activeSessions : undefined;
}

/**
The Runtime's own projection, as the reading carries it, or `undefined`
when the reading has none to carry.
*/
export function runtimeLiveRuntime(reading: RuntimeLiveProjectionReading | null | undefined): ControlApiRuntimeResponse | undefined {
    const hasProjection = reading !== null && reading !== undefined && (reading.status === "observed" || reading.status === "stale");
    return hasProjection ? reading.projection.runtime : undefined;
}

/**
The state a count presents to the surfaces that render it.
*/
export type RuntimeLiveCountState = "observed" | "stale" | "unobserved";

/**
The state a count presents.

The state is about the number on screen, not about the reading that
carried it: a count with no live-agent source has nothing to show and is
unobserved, a count kept from an earlier read is stale, and a count that
is there is observed -- whether the server rendered it or the browser
polled it. A reading that has not answered is not an observation, but it
is also not the absence of one, so the value the server rendered still
counts as observed.
*/
export function runtimeLiveCountState(
    reading: RuntimeLiveProjectionReading | null | undefined,
    liveAgents: ControlApiLiveAgentCounts | null | undefined
): RuntimeLiveCountState {
    if (reading !== null && reading !== undefined && reading.status === "stale") return "stale";
    if (liveAgents === null || liveAgents === undefined) return "unobserved";
    return "observed";
}
