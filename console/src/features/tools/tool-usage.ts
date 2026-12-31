import type { ToolCatalogItem, ToolUsageEvidence, UsageScopedPanelResponse } from "@simulatorlife/autodev-core";

type ToolUsageSource = Extract<UsageScopedPanelResponse, { readonly scope: "tool-usage" }>["source"];
type AvailableToolUsageSource = Extract<ToolUsageSource, { readonly kind: "available" }>;

/**
Resolve use, failure, and latency evidence through the exact backend identity
the gateway stamped on each span. A missing server is never guessed from a
display name, and missing groups are zero only when the source reconciles
against its global total.
*/
export function toolUsageEvidence(source: AvailableToolUsageSource, tool: Pick<ToolCatalogItem, "name" | "server">): ToolUsageEvidence {
    const server = tool.server;
    if (!server) {
        return {
            calls: null,
            errors: null,
            p50DurationMs: null,
            p95DurationMs: null,
            callsPartial: false,
            errorsPartial: false,
            observed: false
        };
    }

    const callRow = source.callsByServerAndTool?.find((row) => row.server === server && row.tool === tool.name);
    const errorRow = source.errorsByServerAndTool?.find((row) => row.server === server && row.tool === tool.name);
    const calls = source.callsByServerAndTool === null ? null : (callRow?.calls ?? (source.callsPartial ? null : 0));
    const errors = source.errorsByServerAndTool === null ? null : (errorRow?.errors ?? (source.errorsPartial ? null : 0));

    return {
        calls,
        errors,
        p50DurationMs: source.callsPartial ? null : (callRow?.p50DurationMs ?? null),
        p95DurationMs: source.callsPartial ? null : (callRow?.p95DurationMs ?? null),
        callsPartial: calls !== null && source.callsPartial,
        errorsPartial: errors !== null && source.errorsPartial,
        observed: calls !== null || errors !== null
    };
}

/**
What the tool's usage panel shows.

A missing row is zero only after the matching breakdown is complete. A row
from an incomplete breakdown remains a lower bound. Pending is separate from
both: the panel has not received its telemetry read yet.
*/
export type ToolUsageState =
    | { readonly kind: "pending" }
    | { readonly kind: "not-configured" }
    | { readonly kind: "unavailable" }
    | { readonly kind: "not-observed" }
    | { readonly kind: "observed"; readonly evidence: ToolUsageEvidence };
