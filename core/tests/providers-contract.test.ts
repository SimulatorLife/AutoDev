import assert from "node:assert/strict";
import test from "node:test";

import type { z } from "zod";

import { type ProviderModelDiscoveryStatus } from "../src/control-api/provider-model-discovery.ts";
import {
    CONTROL_API_PROVIDER_CHECK_SCHEMA_ID,
    CONTROL_API_PROVIDER_VERSIONS_SCHEMA_ID,
    CONTROL_API_PROVIDER_VERSIONS_SOURCE,
    CONTROL_API_PROVIDERS_SCHEMA_ID,
    controlApiProviderCheckResponseSchema,
    controlApiProvidersResponseSchema,
    controlApiProviderVersionsResponseSchema,
    type providerRoleAssignmentSchema,
    type providerRolePrioritySchema,
    providerRoleSchema
} from "../src/control-api/providers.ts";
import {
    isProviderRolePriority,
    PROVIDER_ROLES,
    type ProviderRole,
    type ProviderRoleAssignment,
    type ProviderRolePriority
} from "../src/routing/types.ts";

const TS = "2026-11-27T08:00:00.000Z";
const RECONCILIATION = {
    status: {
        convergence: "converged",
        desiredGeneration: "gen-1",
        observedGeneration: "gen-1",
        lastApplyAt: TS,
        lastObservationAt: TS,
        lastError: null,
        explanation: "Converged."
    },
    history: []
};

const ROLE_ASSIGNMENT = {
    priority: 1,
    model: "gpt-5",
    mutable: true,
    convergence: RECONCILIATION.status
};

const PROVIDER_ROW = {
    id: "codex",
    links: { usage: "https://usage.example.test", documentation: null },
    route: {
        pattern: "^codex/",
        baseUrl: "http://127.0.0.1:4100",
        healthUrl: null
    },
    credential: { envKey: "OPENAI_API_KEY", configured: true },
    disabled: false,
    roles: { orchestrator: ROLE_ASSIGNMENT, subagent: ROLE_ASSIGNMENT },
    agentLimits: { perSession: null, acrossSessions: 4 },
    unsettledAgentTurns: 0,
    agentModels: [{ role: "coder", tier: "balanced", model: null, tierModel: "gpt-5" }],
    models: [{ tier: "balanced", model: "gpt-5" }],
    priorities: [{ tier: "balanced", group: 1 }],
    orchestratorReasoningEffort: "medium",
    health: null,
    reconciliation: RECONCILIATION
};

test("providers response rejects duplicate provider ids and validates role convergence", () => {
    const valid = {
        schema: CONTROL_API_PROVIDERS_SCHEMA_ID,
        orchestratorTier: "balanced",
        quotaAxi: null,
        tiers: [{ tier: "balanced", groups: [["codex"]] }],
        providers: [PROVIDER_ROW]
    };
    assert.equal(controlApiProvidersResponseSchema.safeParse(valid).success, true);
    const { route: _omittedRoute, ...providerWithoutRoute } = PROVIDER_ROW;
    const parsedWithoutRoute = controlApiProvidersResponseSchema.safeParse({
        ...valid,
        providers: [providerWithoutRoute]
    });
    assert.equal(parsedWithoutRoute.success, true);
    assert.equal(parsedWithoutRoute.success && "route" in parsedWithoutRoute.data.providers[0]!, false);
    assert.equal(
        controlApiProvidersResponseSchema.safeParse({
            ...valid,
            providers: [PROVIDER_ROW, PROVIDER_ROW]
        }).success,
        false
    );
    assert.equal(
        controlApiProvidersResponseSchema.safeParse({
            ...valid,
            providers: [{ ...PROVIDER_ROW, roles: { orchestrator: ROLE_ASSIGNMENT } }]
        }).success,
        false
    );
});

test("provider check and CLI versions contracts validate observed and unavailable states", () => {
    assert.equal(
        controlApiProviderCheckResponseSchema.safeParse({
            schema: CONTROL_API_PROVIDER_CHECK_SCHEMA_ID,
            provider: "codex",
            check: { at: TS, ok: true, failureClass: null, detail: "Healthy." },
            health: null
        }).success,
        true
    );
    assert.equal(
        controlApiProviderVersionsResponseSchema.safeParse({
            schema: CONTROL_API_PROVIDER_VERSIONS_SCHEMA_ID,
            source: CONTROL_API_PROVIDER_VERSIONS_SOURCE,
            providers: [
                {
                    provider: "codex",
                    cli: {
                        status: "observed",
                        command: "codex",
                        version: "1.0.0",
                        observedAt: TS
                    }
                },
                {
                    provider: "claude",
                    cli: {
                        status: "unavailable",
                        kind: "not-installed",
                        command: "claude",
                        reason: "Not installed",
                        lastAttemptAt: null
                    }
                }
            ]
        }).success,
        true
    );
});

type AreMutuallyAssignable<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;

const PROVIDER_TYPE_PARITY: [
    AreMutuallyAssignable<ProviderRole, z.infer<typeof providerRoleSchema>>,
    AreMutuallyAssignable<ProviderRolePriority, z.infer<typeof providerRolePrioritySchema>>,
    AreMutuallyAssignable<ProviderRoleAssignment, z.infer<typeof providerRoleAssignmentSchema>>
] = [true, true, true];

test("routing provider role assignment types match their canonical Control API schemas", () => {
    assert.deepEqual(PROVIDER_TYPE_PARITY, [true, true, true]);
    assert.deepEqual(PROVIDER_ROLES, providerRoleSchema.options);
    assert.equal(providerRoleSchema.safeParse("orchestrator").success, true);
    assert.equal(providerRoleSchema.safeParse("subagent").success, true);
    assert.equal(providerRoleSchema.safeParse("worker").success, false);
});

test("the Core schema is the membership source for provider role priorities", () => {
    // One membership source, not one per consumer: a persisted assignment, a
    // submitted update and an operator control all ask this schema, so the
    // set of priorities that exist is the set the schema declares.
    for (const priority of [1, 2, 3, "auto", "disabled"] as const) {
        assert.equal(isProviderRolePriority(priority), true, `${String(priority)} is a priority`);
    }
    for (const value of [0, 4, -1, "1", "Auto", "AUTO", "", null, undefined, {}, ["auto"]]) {
        assert.equal(isProviderRolePriority(value), false, `${JSON.stringify(value)} is not a priority`);
    }
});

test("provider model discovery status is projected from the canonical schema", () => {
    // The status type is extracted from the discriminated union of
    // ControlApiProviderModelDiscovery. This test ensures that the extracted
    // type remains in sync with the schema and prevents silent changes.
    type ProviderDiscoveryStatusCheck = AreMutuallyAssignable<ProviderModelDiscoveryStatus, "observed" | "declared" | "stale" | "unavailable">;
    const statusCheck: ProviderDiscoveryStatusCheck = true;
    assert.equal(statusCheck, true);
});
