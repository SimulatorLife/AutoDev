/**
Server-only read of the MCP gateway's published observation.

This is the server half of the MCP live poll: the browser asks the
Console's own same-origin endpoint, which reads the gateway with the
service credential and answers with the observation.

The read is deliberately one read. The gateway publishes one observation
with its own publication instant, and a surface that shows a live value
needs that observation and nothing else.
*/

import type { ControlApiMcpRuntimeResponse } from "@simulatorlife/autodev-core";

import { type ControlApiConfig, controlApiFailureCode, type ControlApiResult, fetchMcpRuntime } from "./control-api.ts";

/**
The gateway's published observation, as the server read it.
*/
export interface McpLiveRead {
    /**
    When the Console read the gateway.
    */
    readonly observedAt: string;
    readonly runtime: ControlApiMcpRuntimeResponse;
}

export type McpLiveReadResult =
    | { readonly kind: "ok"; readonly read: McpLiveRead }
    | {
          readonly kind: "not-configured";
          readonly code: string;
          readonly message: string;
      }
    | {
          readonly kind: "unavailable";
          readonly code: string;
          readonly message: string;
      };

/**
The observation moment a read carries.

It is the moment the Console read the gateway, not a moment the gateway
published: the gateway's own publication instant is inside the
observation, and an observation that carried an invented publication time
would claim a freshness the read never established.
*/
function mcpLiveObservedAt(now: Date = new Date()): string {
    return now.toISOString();
}

/**
The observation one validated gateway response holds.
*/
export function mcpLiveReadFromRuntime(runtime: ControlApiMcpRuntimeResponse): McpLiveRead {
    return { observedAt: mcpLiveObservedAt(), runtime };
}

/**
The observation a gateway read produced, or `undefined` when the read did
not produce one.
*/
export function mcpLiveReadFromResult(result: ControlApiResult<ControlApiMcpRuntimeResponse>): McpLiveRead | undefined {
    return result.kind === "ok" ? mcpLiveReadFromRuntime(result.data) : undefined;
}

/**
Read the gateway's published observation, failing closed rather than
defaulting to zero.

The signal is the caller's: a browser that has navigated away cancels the
request it made, and the gateway read is cancelled with it rather than
answering a caller that is no longer there.
*/
export async function readMcpLiveProjection(config: ControlApiConfig | null, signal?: AbortSignal): Promise<McpLiveReadResult> {
    if (!config) {
        return {
            kind: "not-configured",
            code: "autodev_control_api_disabled",
            message: "The Control API credential is not configured."
        };
    }
    const result: ControlApiResult<ControlApiMcpRuntimeResponse> = await fetchMcpRuntime(config, signal === undefined ? {} : { signal });
    if (result.kind !== "ok") {
        return {
            kind: "unavailable",
            code: controlApiFailureCode(result),
            message: result.message
        };
    }
    return { kind: "ok", read: mcpLiveReadFromRuntime(result.data) };
}
