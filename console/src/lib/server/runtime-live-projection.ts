/**
Server-only read of the Runtime's live state.

This module owns the one read the Console makes for live state: the
Runtime's own `get-runtime-status` projection, narrowed to the live counts
and the active-session scope. It is the server half of the shared live
polling path -- the browser polls the same-origin endpoint that answers
with what this module produced.

The read is deliberately one read. The Runtime publishes the live counts,
the active sessions and the concurrency state in a single projection, so a
surface that shows a live count needs that projection and nothing else: the
providers catalogue, the routing policy and the historical Usage aggregates
are not live state, and reading them on a five-second cadence was work the
operator never asked for.

The Console's own projection contract lives with the surfaces that show
it, so this module answers with the facts it read and lets the caller
compose the projection. That keeps one owner for the contract and keeps
this module free of a dependency on the browser's copy of it.
*/

import type { ControlApiRuntimeResponse, UsageActiveSessions } from "@simulatorlife/autodev-core";

import { type ControlApiConfig, controlApiFailureCode, type ControlApiResult, fetchRuntime } from "./control-api.ts";
import { activeSessionsFromRuntime } from "./usage-active-sessions.ts";

/**
The Runtime's live state, as the server read it.
*/
export interface RuntimeLiveRead {
    /**
    When the Console read the Runtime.
    */
    readonly observedAt: string;
    readonly runtime: ControlApiRuntimeResponse;
    /**
    The active-session scope, projected by the same rule the Usage scope
    uses so that one live session is never counted two ways.
    */
    readonly activeSessions: UsageActiveSessions;
}

export type RuntimeLiveReadResult =
    | { readonly kind: "ok"; readonly read: RuntimeLiveRead }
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

It is the moment the Console read the Runtime, not a moment the Runtime
published: the Runtime's own publication time is not in the runtime-status
projection, and a projection that carried an invented publication time
would claim a freshness the read never established.
*/
function runtimeLiveObservedAt(now: Date = new Date()): string {
    return now.toISOString();
}

/**
The live state one validated Runtime response holds.
*/
export function runtimeLiveReadFromRuntime(runtime: ControlApiRuntimeResponse, observedAt: string = runtimeLiveObservedAt()): RuntimeLiveRead {
    return {
        observedAt,
        runtime,
        activeSessions: activeSessionsFromRuntime(runtime)
    };
}

/**
The live state a Runtime read produced, or `undefined` when the read did
not produce one.

A page that read the Runtime already has the answer the browser will poll
for, so the live path is seeded from that same read rather than from a
second one.
*/
export function runtimeLiveReadFromResult(result: ControlApiResult<ControlApiRuntimeResponse>): RuntimeLiveRead | undefined {
    return result.kind === "ok" ? runtimeLiveReadFromRuntime(result.data) : undefined;
}

/**
Read the Runtime's live state, failing closed rather than defaulting to
zero.

The signal is the caller's: a browser that has navigated away cancels the
request it made, and the Runtime read is cancelled with it rather than
answering a caller that is no longer there.
*/
export async function readRuntimeLiveProjection(config: ControlApiConfig | null, signal?: AbortSignal): Promise<RuntimeLiveReadResult> {
    if (!config) {
        return {
            kind: "not-configured",
            code: "autodev_control_api_disabled",
            message: "The Control API credential is not configured."
        };
    }
    const result: ControlApiResult<ControlApiRuntimeResponse> = await fetchRuntime(config, signal === undefined ? {} : { signal });
    if (result.kind !== "ok") {
        return {
            kind: "unavailable",
            code: controlApiFailureCode(result),
            message: result.message
        };
    }
    return { kind: "ok", read: runtimeLiveReadFromRuntime(result.data) };
}
