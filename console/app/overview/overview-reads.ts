/**
The Overview's reads: one bounded read per authoritative source, in parallel.

Server-only. Every source keeps its own outcome -- observed, not configured,
or unavailable -- so a failed read is never presented as an empty list or a
zero, and one failing source does not hide the others. Verdicts and quota
exhaustion come from the same projections the Providers page uses; nothing
here derives readiness from raw health values.
*/

import {
    type ControlApiProvidersResponse,
    type ControlApiQualificationResponse,
    exhaustedQuotaByProvider,
    quotaExhaustionEvidence,
    type UsageMetricsData,
    type UsageOperationResponse
} from "@simulatorlife/autodev-core";

import { type McpLiveProjection, mcpLiveProjectionFromRead } from "../../src/components/mcp-live/mcp-live-projection.ts";
import { type RuntimeLiveProjection, runtimeLiveProjectionFromRead } from "../../src/components/runtime-live/runtime-live-projection.ts";
import type {
    OverviewData,
    OverviewFailures,
    OverviewLiveActivity,
    OverviewProviderVerdicts,
    OverviewRead
} from "../../src/features/overview/overview-types.ts";
import { resolveProviderStatus } from "../../src/features/providers/provider-status.ts";
import {
    type ControlApiConfig,
    controlApiFailureCode,
    type ControlApiResult,
    fetchFleetSessionScan,
    fetchMcpRuntime,
    fetchProviders,
    fetchQualification,
    fetchRuntime,
    fetchUsageOperation
} from "../../src/lib/server/control-api.ts";
import { mcpLiveReadFromRuntime } from "../../src/lib/server/mcp-live-projection.ts";
import { runtimeLiveReadFromRuntime } from "../../src/lib/server/runtime-live-projection.ts";

/**
How many of the newest sessions the failure scan reads.
*/
const OVERVIEW_FLEET_SCAN_LIMIT = 10;

/**
How many failing sessions the Overview lists.
*/
const OVERVIEW_FAILING_SESSION_LIMIT = 5;

const NOT_CONFIGURED_CODE = "autodev_control_api_disabled";

function controlFailure(result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>): OverviewRead<never> {
    return {
        status: "unavailable",
        code: controlApiFailureCode(result),
        message: result.message
    };
}

function notConfigured(): OverviewRead<never> {
    return {
        status: "not-configured",
        code: NOT_CONFIGURED_CODE,
        message: "The Control API credential is not configured."
    };
}

/**
A read that threw is an unavailable source, never an empty one.
*/
async function settle<T>(read: () => Promise<OverviewRead<T>>) {
    try {
        return await read();
    } catch (error) {
        return {
            status: "unavailable",
            code: "autodev_overview_read_failed",
            message: error instanceof Error ? error.message : String(error)
        } satisfies OverviewRead<never>;
    }
}

/**
Fold providers into verdict counts using the Providers page's own verdict.
*/
function countProviderVerdicts(response: Pick<ControlApiProvidersResponse, "quotaAxi" | "providers">): OverviewProviderVerdicts {
    const exhaustion = exhaustedQuotaByProvider(response.quotaAxi);
    let ready = 0;
    let quotaExhausted = 0;
    let quotaReportedExhausted = 0;
    let allocationExpected = 0;
    let allocationObserved = 0;
    let notObserved = 0;
    let unavailable = 0;
    let needsAttention = 0;
    for (const provider of response.providers) {
        const reportExhaustion = exhaustion.get(provider.id);
        if (reportExhaustion) quotaReportedExhausted += 1;
        const status = resolveProviderStatus(provider, reportExhaustion);
        // Configuration-blocked routes cannot have an allocation-quota
        // verdict. For every other route require actual Runtime coverage.
        if (!["disabled", "unrouted", "missing-credential"].includes(status.verdict)) {
            allocationExpected += 1;
            if (provider.routingQuota?.models.length) allocationObserved += 1;
        }
        if (status.verdict === "quota-exhausted") quotaExhausted += 1;
        else if (status.verdict === "ready") ready += 1;
        else if (status.tone === "not-observed") notObserved += 1;
        else if (status.tone === "unavailable") unavailable += 1;
        else needsAttention += 1;
    }
    const quotaEvidence = quotaExhaustionEvidence(response.quotaAxi);
    return {
        total: response.providers.length,
        ready,
        quotaExhausted: allocationObserved === allocationExpected && allocationExpected > 0 ? quotaExhausted : null,
        quotaReportedExhausted: quotaEvidence === "fresh" || quotaEvidence === "partial" ? quotaReportedExhausted : null,
        notObserved,
        unavailable,
        needsAttention,
        quotaEvidence
    };
}

function telemetryFailure(code: string, message: string): OverviewRead<never> {
    return { status: "unavailable", code, message };
}

function telemetryRead(result: ControlApiResult<UsageOperationResponse>): OverviewRead<UsageMetricsData> {
    if (result.kind !== "ok") return telemetryFailure(controlApiFailureCode(result), result.message);
    const response = result.data;
    if (response.scope !== "snapshot") {
        return telemetryFailure("autodev_usage_operation_invalid_scope", "The Usage operation returned an unexpected scope.");
    }
    if (response.status === "ok") return { status: "ok", data: response.data.metrics };
    if (response.status === "pending") {
        return telemetryFailure("autodev_usage_operation_pending", "The Usage telemetry read did not complete.");
    }
    if (response.failureCode === "autodev_usage_credentials_disabled") {
        return { status: "not-configured", code: response.failureCode, message: response.failureMessage };
    }
    return telemetryFailure(response.failureCode, response.failureMessage);
}

/**
The source readers; production uses the Console's existing APIs.
*/
export interface OverviewReaders {
    readonly runtime: typeof fetchRuntime;
    readonly mcpRuntime: typeof fetchMcpRuntime;
    readonly providers: typeof fetchProviders;
    readonly fleetScan: typeof fetchFleetSessionScan;
    readonly telemetry: typeof fetchUsageOperation;
    readonly qualification: typeof fetchQualification;
}

const DEFAULT_OVERVIEW_READERS: OverviewReaders = {
    runtime: fetchRuntime,
    mcpRuntime: fetchMcpRuntime,
    providers: fetchProviders,
    fleetScan: fetchFleetSessionScan,
    telemetry: fetchUsageOperation,
    qualification: fetchQualification
};

/**
Read every Overview source once, in parallel.
*/
export async function readOverview(config: ControlApiConfig | null, readers: OverviewReaders = DEFAULT_OVERVIEW_READERS): Promise<OverviewData> {
    const [runtimeOutcome, mcpOutcome, providers, failures, telemetry, qualification] = await Promise.all([
        settle<{ readonly liveActivity: OverviewLiveActivity; readonly projection: RuntimeLiveProjection }>(async () => {
            if (config === null) return notConfigured();
            const result = await readers.runtime(config);
            if (result.kind !== "ok") return controlFailure(result);
            const projection = runtimeLiveProjectionFromRead(runtimeLiveReadFromRuntime(result.data));
            return {
                status: "ok",
                data: {
                    liveActivity: {
                        activeSessions: projection.activeSessions,
                        liveAgents: projection.runtime.liveAgents
                    },
                    projection
                }
            };
        }),
        settle<McpLiveProjection>(async () => {
            if (config === null) return notConfigured();
            const result = await readers.mcpRuntime(config);
            if (result.kind !== "ok") return controlFailure(result);
            return { status: "ok", data: mcpLiveProjectionFromRead(mcpLiveReadFromRuntime(result.data)) };
        }),
        settle<OverviewProviderVerdicts>(async () => {
            if (config === null) return notConfigured();
            const result = await readers.providers(config);
            if (result.kind !== "ok") return controlFailure(result);
            return { status: "ok", data: countProviderVerdicts(result.data) };
        }),
        settle<OverviewFailures>(async () => {
            if (config === null) return notConfigured();
            const result = await readers.fleetScan(OVERVIEW_FLEET_SCAN_LIMIT, config);
            if (result.kind !== "ok") return controlFailure(result);
            const { sessions, totals } = result.data;
            const knownFailures = (row: (typeof sessions)[number]): number => (row.toolFailures ?? 0) + (row.routerFailures ?? 0);
            const failing = sessions.filter((row) => knownFailures(row) > 0).toSorted((a, b) => knownFailures(b) - knownFailures(a));
            const failureSessionsObserved = sessions.filter((row) => row.toolFailures !== null || row.routerFailures !== null).length;
            return {
                status: "ok",
                data: {
                    scannedSessions: totals.sessions,
                    scanLimit: result.data.limit,
                    toolFailureSessionsObserved: totals.rolloutSessionsObserved,
                    routerFailureSessionsObserved: totals.routerSessionsObserved,
                    failureSessionsObserved,
                    toolFailures: totals.rolloutSessionsObserved > 0 ? sessions.reduce((sum, row) => sum + (row.toolFailures ?? 0), 0) : null,
                    routerFailures: totals.routerSessionsObserved > 0 ? sessions.reduce((sum, row) => sum + (row.routerFailures ?? 0), 0) : null,
                    failingSessionCount: failureSessionsObserved > 0 ? failing.length : null,
                    failingSessions: failing.slice(0, OVERVIEW_FAILING_SESSION_LIMIT).map((row) => ({
                        id: row.id,
                        lastWrite: row.lastWrite,
                        toolFailures: row.toolFailures,
                        routerFailures: row.routerFailures
                    }))
                }
            };
        }),
        settle<UsageMetricsData>(async () => {
            if (config === null) return notConfigured();
            return telemetryRead(await readers.telemetry({ scope: "snapshot", range: "24H" }, config));
        }),
        settle<ControlApiQualificationResponse>(async () => {
            if (config === null) return notConfigured();
            const result = await readers.qualification(config);
            return result.kind === "ok" ? { status: "ok", data: result.data } : controlFailure(result);
        })
    ]);
    const liveActivity: OverviewRead<OverviewLiveActivity> =
        runtimeOutcome.status === "ok" ? { status: "ok", data: runtimeOutcome.data.liveActivity } : runtimeOutcome;
    const liveProjection = runtimeOutcome.status === "ok" ? runtimeOutcome.data.projection : undefined;
    const mcpLiveProjection = mcpOutcome.status === "ok" ? mcpOutcome.data : undefined;
    return { liveActivity, liveProjection, mcpLiveProjection, providers, failures, telemetry, qualification };
}
