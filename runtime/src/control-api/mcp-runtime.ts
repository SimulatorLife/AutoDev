import {
    CONTROL_API_MCP_RUNTIME_SCHEMA_ID,
    type ControlApiMcpRuntimeHealth,
    type ControlApiMcpRuntimeHealthCounts,
    type ControlApiMcpRuntimeResponse
} from "@simulatorlife/autodev-core";
import { readMcpGatewayRuntimeEvidence } from "@simulatorlife/autodev-runtime/platform";

const MCP_RUNTIME_EVIDENCE_SOURCE = "mcp-gateway";

/**
The Runtime's observation of the MCP servers its agents have reached.

The catalog answers what is declared; this observation reports what the
shared gateway has actually served. No published ledger means no gateway
has reported, which is unavailable rather than an observation of nothing.
*/
export function mcpRuntimeView(codexHome: string): ControlApiMcpRuntimeResponse {
    const evidence = readMcpGatewayRuntimeEvidence(codexHome);
    const observed = evidence?.servers ?? null;
    const servers = observed ?? [];
    // The contract's counts are readonly, so build them locally rather than
    // incrementing the published object in place.
    const counts: Record<ControlApiMcpRuntimeHealth, number> = {
        ready: 0,
        error: 0,
        stale: 0,
        configured: 0,
        observed: 0
    };
    for (const server of servers) {
        counts[server.health] += 1;
    }
    const health: ControlApiMcpRuntimeHealthCounts | null =
        observed === null
            ? null
            : {
                  ready: counts.ready,
                  error: counts.error,
                  stale: counts.stale,
                  configured: counts.configured,
                  observed: counts.observed
              };
    return {
        schema: CONTROL_API_MCP_RUNTIME_SCHEMA_ID,
        source: MCP_RUNTIME_EVIDENCE_SOURCE,
        publishedAt: evidence?.publishedAt ?? null,
        inFlight: evidence?.inFlight ?? null,
        nativeTasks: evidence?.nativeTasks ?? null,
        nativeTaskScopes: evidence?.nativeTaskScopes ?? null,
        commandScheduler: evidence?.commandScheduler ?? null,
        observedServers: observed === null ? null : servers.length,
        health,
        servers
    };
}
