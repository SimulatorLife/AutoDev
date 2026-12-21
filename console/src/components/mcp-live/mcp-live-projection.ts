/**
The MCP gateway's published observation: the one read every live MCP
surface shares.

The MCP list and detail views used to keep their gateway observation
current by asking the router to re-render the whole route every five
seconds. The gateway publishes that observation on its own cadence and
records the instant it published it, so the Console's job is to read it
and show it -- not to re-render everything around it every five seconds.

This module is that observation's contract, shared by the server route
that reads it and by the browser that polls it. It is the same shape as
the Runtime's live projection, because it is the same question: one
source, one narrow read, one reading.
*/

import { type ControlApiMcpRuntimeResponse, isRecord } from "@simulatorlife/autodev-core";

import { createLiveProjectionContract, type LivePollReading, type LiveProjectionResponse } from "../live-poll/live-poll.ts";

/**
The schema the Console's own MCP live projection publishes.
*/
export const MCP_LIVE_PROJECTION_SCHEMA_ID = "autodev-console-mcp-live-projection-v1";

/**
The same-origin endpoint the browser polls for the observation.
*/
export const MCP_LIVE_PROJECTION_ENDPOINT = "/api/mcp/live-projection";

/**
The gateway's published observation, as the Console read it.
*/
export interface McpLiveProjection {
    readonly schema: typeof MCP_LIVE_PROJECTION_SCHEMA_ID;
    /**
    When the Console read the gateway.
    */
    readonly observedAt: string;
    /**
    The gateway's own validated observation.

    The whole of it: a surface that shows a live value must be able to read
    that value from the gateway's own answer rather than from a second
    opinion about it. The publication instant it carries is the gateway's
    own, and it is what says how fresh the observation is.
    */
    readonly runtime: ControlApiMcpRuntimeResponse;
}

/**
What the endpoint answers.

The three outcomes are the three the read can have, and they are kept apart
because they are different facts: the observation was read, the Control
API credential is not configured, or the read could not be made.
*/
export type McpLiveProjectionResponse = LiveProjectionResponse<typeof MCP_LIVE_PROJECTION_SCHEMA_ID, McpLiveProjection>;

/**
What the browser knows about the observation.
*/
export type McpLiveProjectionReading = LivePollReading<McpLiveProjection>;

/**
Whether the gateway's published ledger is live.

No observation is not an observed empty ledger, and a stale gateway verdict
is not a live one. All surfaces use this predicate so they share that meaning.
*/
export function isMcpGatewayLedgerLive(runtime: ControlApiMcpRuntimeResponse | null): boolean {
    if (runtime === null || runtime.observedServers === null) return false;
    return runtime.servers.every((server) => server.health !== "stale");
}

/**
Whether a body is an observation this Console can read.

The endpoint's body crosses the same-origin boundary as any other response
the browser parses, so it is checked rather than cast. The gateway's own
observation is validated by the Control API contract on the server; what
the browser checks is that the envelope and the observation it carries are
there.
*/
function isMcpLiveProjection(value: unknown): value is McpLiveProjection {
    if (!isRecord(value) || value.schema !== MCP_LIVE_PROJECTION_SCHEMA_ID || typeof value.observedAt !== "string" || value.observedAt.length === 0)
        return false;
    return isRecord(value.runtime);
}

export const MCP_LIVE_PROJECTION_CONTRACT = createLiveProjectionContract({
    schema: MCP_LIVE_PROJECTION_SCHEMA_ID,
    isProjection: isMcpLiveProjection,
    readFailureCode: "autodev_mcp_live_projection_read_failed",
    readFailureMessage: "The MCP gateway observation could not be read."
});

/**
The projection a server read of the gateway becomes.

The Console's projection is the gateway's own validated observation plus
the moment the Console read it at, so a surface that shows a live value
reads that value from the gateway's answer rather than from a second
opinion about it.
*/
export function mcpLiveProjectionFromRead(read: { readonly observedAt: string; readonly runtime: ControlApiMcpRuntimeResponse }): McpLiveProjection {
    return {
        schema: MCP_LIVE_PROJECTION_SCHEMA_ID,
        observedAt: read.observedAt,
        runtime: read.runtime
    };
}
