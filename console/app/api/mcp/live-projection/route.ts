/**
The same-origin endpoint the browser polls for the MCP gateway's published
observation.

This route exists so that a live MCP surface can stay current without
re-rendering the route it sits on. The browser asks this route instead,
and this route reads exactly one source: the gateway's own published
observation, read with the server-side service credential.

The answer is never cached. A live value that a cache served would be a
value the operator is looking at that the gateway has already published
past.
*/

import { NextResponse } from "next/server.js";

import {
    MCP_LIVE_PROJECTION_CONTRACT,
    mcpLiveProjectionFromRead,
    type McpLiveProjectionResponse
} from "../../../../src/components/mcp-live/mcp-live-projection.ts";
import { readControlApiConfig } from "../../../../src/lib/server/control-api.ts";
import { readMcpLiveProjection } from "../../../../src/lib/server/mcp-live-projection.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/**
The outcome the route answers with when the Control API credential is not
configured.
*/
const NOT_CONFIGURED = "not-configured" as const;

function response(body: McpLiveProjectionResponse, status: number): NextResponse<McpLiveProjectionResponse> {
    return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

export async function GET(request: Request): Promise<NextResponse<McpLiveProjectionResponse>> {
    const config = readControlApiConfig();
    if (config === null) {
        return response(
            MCP_LIVE_PROJECTION_CONTRACT.unavailableResponse(
                NOT_CONFIGURED,
                "autodev_control_api_disabled",
                "The AutoDev Control API service credential is not configured."
            ),
            503
        );
    }

    // The caller's cancellation travels into the gateway read, so a browser
    // that has navigated away does not leave a read running for a surface
    // that is gone.
    const result = await readMcpLiveProjection(config, request.signal);
    if (result.kind === "ok") {
        return response(MCP_LIVE_PROJECTION_CONTRACT.observedResponse(mcpLiveProjectionFromRead(result.read)), 200);
    }
    return response(
        MCP_LIVE_PROJECTION_CONTRACT.unavailableResponse(
            result.kind === NOT_CONFIGURED ? NOT_CONFIGURED : "unavailable",
            result.code,
            result.message
        ),
        result.kind === NOT_CONFIGURED ? 503 : 502
    );
}
