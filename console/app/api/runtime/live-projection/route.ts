/**
The same-origin endpoint the browser polls for the Runtime's live state.

This route exists so that a live-count surface can stay current without
re-rendering the route it sits on. The Console used to ask the router to
refresh the whole page every five seconds, which Next.js 16.5.1 documents as
a new request to the server plus a re-render of every Server Component on
the route -- three to six no-store Control API reads per tick on the pages
that carry live counts, for one narrow answer.

So the browser asks this route instead, and this route reads exactly one
source: the Runtime's own `get-runtime-status` projection, narrowed to the
live counts and the active-session scope. The service credential stays on
the server; the browser never sees it, and never asks for a source this
route does not read.

The answer is never cached. A live count that a cache served would be a
count the operator is looking at that the Runtime has already moved past.
*/

import { NextResponse } from "next/server.js";

import {
    RUNTIME_LIVE_PROJECTION_SCHEMA_ID,
    runtimeLiveProjectionFromRead,
    type RuntimeLiveProjectionResponse
} from "../../../../src/components/runtime-live/runtime-live-projection.ts";
import { readControlApiConfig } from "../../../../src/lib/server/control-api.ts";
import { readRuntimeLiveProjection } from "../../../../src/lib/server/runtime-live-projection.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/**
The outcome the route answers with when the Control API credential is not
configured.
*/
const NOT_CONFIGURED = "not-configured" as const;

function response(body: RuntimeLiveProjectionResponse, status: number): NextResponse<RuntimeLiveProjectionResponse> {
    return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

export async function GET(request: Request): Promise<NextResponse<RuntimeLiveProjectionResponse>> {
    const config = readControlApiConfig();
    if (config === null) {
        return response(
            {
                schema: RUNTIME_LIVE_PROJECTION_SCHEMA_ID,
                status: NOT_CONFIGURED,
                code: "autodev_control_api_disabled",
                message: "The AutoDev Control API service credential is not configured."
            },
            503
        );
    }

    // The caller's cancellation travels into the Runtime read, so a browser
    // that has navigated away does not leave a read running for a surface
    // that is gone.
    const result = await readRuntimeLiveProjection(config, request.signal);
    if (result.kind === "ok") {
        return response({ schema: RUNTIME_LIVE_PROJECTION_SCHEMA_ID, status: "ok", projection: runtimeLiveProjectionFromRead(result.read) }, 200);
    }
    return response(
        {
            schema: RUNTIME_LIVE_PROJECTION_SCHEMA_ID,
            status: result.kind === NOT_CONFIGURED ? NOT_CONFIGURED : "unavailable",
            code: result.code,
            message: result.message
        },
        result.kind === NOT_CONFIGURED ? 503 : 502
    );
}
