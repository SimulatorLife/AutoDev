import {
    CONTROL_API_ROUTING_SCHEMA_ID,
    type ControlApiAllocation,
    type ControlApiRoutingResponse,
    controlApiRoutingResponseSchema
} from "@simulatorlife/autodev-core";
import { getDefaultConcurrencyManager } from "@simulatorlife/autodev-runtime/router/concurrency";
import { COOLDOWNS } from "@simulatorlife/autodev-runtime/router/cooldown";
import { NO_EXCLUDED_CANDIDATES } from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTES, ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";

import { declaredDelegatedRoleNames } from "../shared/execution-contract.ts";

function allocationVerdicts(now: number): ControlApiAllocation[] {
    const roles = ["orchestrator", ...declaredDelegatedRoleNames()];
    return roles.map((role) => {
        const verdict = ROUTING_POLICY.allocationRoleVerdict(role, {}, NO_EXCLUDED_CANDIDATES, now);
        return {
            role: verdict.role,
            tier: verdict.tier,
            candidates: verdict.candidates.map((candidate) => ({
                provider: candidate.provider,
                model: candidate.model,
                status: candidate.status,
                reason: candidate.reason,
                detail: candidate.detail
            }))
        };
    });
}

/**
Read the router's current runtime policy, routes, cooldowns, and allocation
verdicts without recording an allocation.
*/
export async function readControlApiRoutingView(now: number): Promise<ControlApiRoutingResponse> {
    await ROUTING_POLICY.refreshManagedTransportReadiness();
    const activeCooldowns: Record<string, unknown> = {};
    for (const route of ROUTES) {
        const entry = COOLDOWNS.get(route.provider, now);
        if (entry) {
            activeCooldowns[route.provider] = entry;
        }
    }
    return controlApiRoutingResponseSchema.parse({
        schema: CONTROL_API_ROUTING_SCHEMA_ID,
        runtime: ROUTING_POLICY.runtimeState(),
        routes: ROUTES.map((route) => ({
            provider: route.provider,
            baseUrl: route.baseUrl
        })),
        cooldowns: activeCooldowns,
        concurrency: getDefaultConcurrencyManager().concurrencyStatus(now),
        allocation: allocationVerdicts(now)
    });
}
