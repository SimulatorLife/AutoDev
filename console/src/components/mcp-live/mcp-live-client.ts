/**
The browser's read of the MCP gateway's published observation.

The browser never holds the Control API credential and never reads the
gateway directly: it asks the Console's own same-origin endpoint, which
reads the gateway with the server-side credential and answers with the
observation.
*/

import { readLiveProjectionEndpoint, scopeLiveProjectionFailureCode } from "../live-poll/live-poll-client.ts";
import { MCP_LIVE_PROJECTION_CONTRACT, MCP_LIVE_PROJECTION_ENDPOINT, type McpLiveProjectionResponse } from "./mcp-live-projection.ts";

export interface McpLiveReadOptions {
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

/**
Read the gateway's published observation from the Console's own endpoint.
*/
export function readMcpLiveProjectionFromEndpoint(options: McpLiveReadOptions = {}): Promise<McpLiveProjectionResponse> {
    return readLiveProjectionEndpoint({
        endpoint: MCP_LIVE_PROJECTION_ENDPOINT,
        parse: MCP_LIVE_PROJECTION_CONTRACT.parseResponse,
        failure: (code, message) =>
            MCP_LIVE_PROJECTION_CONTRACT.unavailableResponse("unavailable", scopeLiveProjectionFailureCode(code, "mcp"), message),
        ...options
    });
}
