/**
The browser's read of the Runtime's live projection.

The browser never holds the Control API credential and never reads the
Runtime directly: it asks the Console's own same-origin endpoint, which
reads the Runtime with the server-side credential and answers with the
projected live state. That is the whole reason the endpoint exists -- it
keeps the credential on the server and lets a five-second cadence cost one
narrow read instead of a whole route re-render.
*/

import { readLiveProjectionEndpoint, scopeLiveProjectionFailureCode } from "../live-poll/live-poll-client.ts";
import { RUNTIME_LIVE_PROJECTION_CONTRACT, RUNTIME_LIVE_PROJECTION_ENDPOINT, type RuntimeLiveProjectionResponse } from "./runtime-live-projection.ts";

export interface RuntimeLiveReadOptions {
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

/**
Read the live projection from the Console's own endpoint, answering with
what the endpoint said.

It is named for its source because the server-side read of the same
projection has its own name: one reads the Runtime with the service
credential, the other reads the Console's endpoint from the browser.
*/
export function readRuntimeLiveProjectionFromEndpoint(options: RuntimeLiveReadOptions = {}): Promise<RuntimeLiveProjectionResponse> {
    return readLiveProjectionEndpoint({
        endpoint: RUNTIME_LIVE_PROJECTION_ENDPOINT,
        parse: RUNTIME_LIVE_PROJECTION_CONTRACT.parseResponse,
        failure: (code, message) =>
            RUNTIME_LIVE_PROJECTION_CONTRACT.unavailableResponse("unavailable", scopeLiveProjectionFailureCode(code, "runtime"), message),
        ...options
    });
}
