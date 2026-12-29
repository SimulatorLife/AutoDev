/**
The browser's read of a live projection.

The browser never holds the Control API credential and never reads a live
source directly: it asks the Console's own same-origin endpoint, which
reads the source with the server-side credential and answers with the
projected live state. That is the whole reason the endpoints exist -- they
keep the credential on the server and let a five-second cadence cost one
narrow read instead of a whole route re-render.
*/

import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";

/**
How long the browser waits for the endpoint before giving the read up.

The endpoint has its own deadline -- the Control API read runs under the
Console's budget -- so this is the outer bound for the case the endpoint
itself never answers. Without it a read that never settles would hold the
polling slot forever and the live values would stop moving while the page
still looked fine.
*/
const LIVE_POLL_READ_TIMEOUT_MS = 30_000;
const LIVE_POLL_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const LIVE_PROJECTION_FAILURE_PREFIX = /^autodev_live_projection_/u;

/**
Preserve the projection's source in a shared endpoint failure code.
*/
export function scopeLiveProjectionFailureCode(code: string, source: "mcp" | "runtime"): string {
    return code.replace(LIVE_PROJECTION_FAILURE_PREFIX, () =>
        source === "mcp" ? "autodev_mcp_live_projection_" : "autodev_runtime_live_projection_"
    );
}

export interface LivePollClientOptions<Answer> {
    /**
    The same-origin endpoint the projection is read from.
    */
    readonly endpoint: string;
    /**
    The endpoint's body read as an answer, or `null` when it is not one.
    */
    readonly parse: (body: unknown) => Answer | null;
    /**
    The answer a failed read produces.
    */
    readonly failure: (code: string, message: string) => Answer;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

/**
Read a live projection from one of the Console's own endpoints.

A body the Console cannot read is a failed read, not an empty
observation: the reading reports the failure and keeps whatever the
previous reading knew.
*/
export async function readLiveProjectionEndpoint<Answer>(options: LivePollClientOptions<Answer>): Promise<Answer> {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    let hasTimedOut = false;
    const timeout = setTimeout(() => {
        hasTimedOut = true;
        controller.abort();
    }, options.timeoutMs ?? LIVE_POLL_READ_TIMEOUT_MS);
    const stopOnCallerAbort = (): void => controller.abort();
    const abortFailure = (): { readonly code: string; readonly message: string } | null => {
        if (options.signal?.aborted === true) {
            return {
                code: "autodev_live_projection_read_cancelled",
                message: "The live projection read was cancelled before it answered."
            };
        }
        if (hasTimedOut) {
            return {
                code: "autodev_live_projection_read_timed_out",
                message: "The Console's live-projection endpoint did not answer in time."
            };
        }
        return null;
    };
    options.signal?.addEventListener("abort", stopOnCallerAbort, { once: true });
    // A caller that has already given up is not a read to make.
    if (options.signal?.aborted === true) controller.abort();
    try {
        const response = await fetchImpl(options.endpoint, {
            method: "GET",
            headers: { accept: "application/json" },
            // The projection is live state: a cached answer would be a value
            // the operator is looking at that the source has already moved
            // past.
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal
        });
        const bodyResult = await readBoundedJsonResponse(response, {
            maxBytes: LIVE_POLL_MAX_RESPONSE_BYTES,
            signal: controller.signal,
            label: "Console live-projection response"
        });
        if (bodyResult.kind !== "ok") {
            const aborted = abortFailure();
            if (aborted !== null) return options.failure(aborted.code, aborted.message);
            return options.failure(
                "autodev_live_projection_unreadable_response",
                "The Console's live-projection endpoint answered with a body the Console could not read."
            );
        }
        const parsed = options.parse(bodyResult.data);
        if (parsed !== null) {
            return parsed;
        }
        return options.failure(
            "autodev_live_projection_invalid_response",
            `The Console's live-projection endpoint answered with a status the Console does not recognise (${response.status}).`
        );
    } catch (error) {
        // A cancelled read and a read that never answered are different
        // facts, and a surface that has moved on says which one it was.
        const aborted = abortFailure();
        if (aborted !== null) return options.failure(aborted.code, aborted.message);
        const message = error instanceof Error ? error.message : "The Console's live-projection endpoint could not be reached.";
        return options.failure("autodev_live_projection_read_failed", message);
    } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", stopOnCallerAbort);
    }
}
