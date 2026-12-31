import { createHash } from "node:crypto";

import {
    type AgentOccupancy,
    buildReconciliationView,
    CONTROL_API_PROVIDER_MODEL_DISCOVERY_SCHEMA_ID,
    CONTROL_API_PROVIDER_VERSIONS_SCHEMA_ID,
    CONTROL_API_PROVIDER_VERSIONS_SOURCE,
    CONTROL_API_PROVIDERS_SCHEMA_ID,
    type ControlApiProviderModelApi,
    type ControlApiProviderModelsResponse,
    controlApiProviderModelsResponseSchema,
    type ControlApiProviderRecord,
    type ControlApiProviderRoleAssignment,
    type ControlApiProvidersResponse,
    controlApiProvidersResponseSchema,
    type ControlApiProviderVersionsResponse,
    controlApiProviderVersionsResponseSchema,
    isAntigravityProvider,
    type OperationHistoryEntry,
    PROVIDER_ROLES,
    type ProviderRole,
    type QuotaAxiReport,
    type ReconciliationStatus,
    type ReconciliationView
} from "@simulatorlife/autodev-core";
import { auditEnvelopesToHistory, boundReconciliationError } from "@simulatorlife/autodev-data";
import { ROUTES, ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { findAcpExecutor } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { modelApiHostsFor } from "@simulatorlife/autodev-runtime/shared/model-api-providers";

import { declaredDelegatedRoleNames } from "../shared/execution-contract.ts";
import { catalogReasoning, modelEffort, providerReasoningLevels } from "../shared/model-catalog.ts";
import { providerControlCatalogRpcResponseSchema } from "../shared/provider-catalog-rpc.ts";
import { createSourceSlot } from "../shared/source-slot.ts";
import { getControlApiProviderModelDiscoverySnapshot } from "./model-catalog.ts";
import { findLatestAuditFor, getOperationHistory, historyForResource, latestAuditEvidence } from "./operation-audit.ts";
import { controlApiAgentOccupancy, controlApiProviderHealth } from "./provider-health.ts";

/**
Shared identity of the provider resource in the Runtime Control API.
*/
export const CONTROL_API_PROVIDERS_PATH = "/control/providers";

const providerQuotaAxiSource = createSourceSlot<() => QuotaAxiReport | null>();
const providerCliVersionSource = createSourceSlot<() => ControlApiProviderVersionsResponse>();

/**
Publish quota-axi's report without reshaping its provider-owned fields.
*/
export function setControlApiProviderQuotaAxiSource(source: (() => QuotaAxiReport | null) | null): void {
    providerQuotaAxiSource.current = source;
}

/**
Register the Runtime-owned provider CLI version snapshot without starting a read.
*/
export function setControlApiProviderCliVersionSource(source: (() => ControlApiProviderVersionsResponse) | null): void {
    providerCliVersionSource.current = source;
}

function providerRoleConvergence(provider: string, role: ProviderRole): ReconciliationStatus {
    const resource = `${CONTROL_API_PROVIDERS_PATH}/${provider}/roles/${role}`;
    const latest = findLatestAuditFor(resource);
    const isObserved = ROUTING_POLICY.isProviderEnabledForRole(provider, role) === true;
    const desiredGeneration = `${role}:enabled=${isObserved ? "true" : "false"}`;
    const observedGeneration = desiredGeneration;
    return buildReconciliationView({
        evidence: {
            desiredGeneration,
            observedGeneration,
            lastApplyAt: latest?.timestamp ?? null,
            // The router serves this role's admission live, so it is observed now.
            lastObservationAt: new Date().toISOString(),
            lastError: boundReconciliationError(latest?.reason ?? null)
        },
        history: historyForResource(resource),
        hasObservation: true
    }).status;
}

/**
The provider's own audit resources: the provider path itself (its global
enablement), its agent limits, and its role assignments.

`getOperationHistory` matches by prefix, so the provider path `claude` would
also match the history of a provider named `claude-code`. A provider's
resources are therefore matched exactly here: the provider path itself, or
anything under it.
*/
function isProviderResource(provider: string, resource: string): boolean {
    const base = `${CONTROL_API_PROVIDERS_PATH}/${provider}`.toLowerCase();
    const candidate = resource.toLowerCase();
    return candidate === base || candidate.startsWith(`${base}/`);
}

/**
The audit envelopes recorded for one provider's own resources.

The provider path is recorded with the id as it was typed, so the comparison
ignores case.
*/
function providerAuditEnvelopes(provider: string): readonly Record<string, unknown>[] {
    return getOperationHistory().filter((entry) => typeof entry.resource === "string" && isProviderResource(provider, entry.resource));
}

function historyForProvider(provider: string): readonly OperationHistoryEntry[] {
    return auditEnvelopesToHistory(providerAuditEnvelopes(provider));
}

/**
The identity of one provider's configured routing state.

The state covered here is the part of the routing policy the operator can
change through the Control API: whether the provider is disabled, its agent
limits, and its assignment in each provider role. The digest is taken over a
canonical serialization of that state, so it changes exactly when the
provider's configuration changes and is the same for two providers in the
same state.

The role assignments are recorded as the operator set them. An assignment
that was never made reads as `unset` rather than as the default priority,
because "the operator chose this" and "nobody has touched this" are
different histories for the same served configuration.
*/
function providerConfigGeneration(provider: string): string {
    const limits = ROUTING_POLICY.limitsFor(provider);
    const roles = PROVIDER_ROLES.map((role) => {
        const assignment = ROUTING_POLICY.assignmentFor(provider, role);
        return [role, assignment?.priority ?? "unset", assignment?.model ?? "unset", assignment?.reasoningEffort ?? "unset"].join(":");
    }).join(",");
    const serialized = [
        `enabled=${ROUTING_POLICY.isProviderEnabled(provider) ? "true" : "false"}`,
        `limits=${limits ? `${limits.perSession ?? "unlimited"}/${limits.acrossSessions ?? "unlimited"}` : "unlimited"}`,
        `roles=${roles}`
    ].join(";");
    return createHash("sha256").update(serialized, "utf8").digest("hex");
}

/**
The reconciliation view for one provider.

A provider's routing configuration is Runtime-owned: the router consults the
live routing policy for every request, so there is no separate projection to
refresh and nothing to restart between an apply and its effect. The desired
generation is the provider's configured routing state, and the observed
generation is the state the router is serving, read now -- so the view is
observed on every read, whether or not anything was ever written through the
Control API. The last apply is the last Control API write, when there was
one, and a provider whose last write failed reports that error.
*/
function providerReconciliationView(provider: string): ReconciliationView {
    const desiredGeneration = providerConfigGeneration(provider);
    const latest = latestAuditEvidence(providerAuditEnvelopes(provider));
    return buildReconciliationView({
        evidence: {
            desiredGeneration,
            observedGeneration: desiredGeneration,
            lastApplyAt: latest?.timestamp ?? null,
            lastObservationAt: new Date().toISOString(),
            lastError: boundReconciliationError(latest?.reason ?? null)
        },
        history: historyForProvider(provider),
        hasObservation: true
    });
}

/**
One entry per provider role, keyed by role.

`Object.fromEntries` over `PROVIDER_ROLES` produces exactly this at runtime,
but its result type is an index signature, so the compiler saw a record that
might be missing every role and rejected it against `Record<ProviderRole, …>`.
The cast is confined here, and it is safe precisely because the loop runs over
the same `PROVIDER_ROLES` the record type enumerates -- adding a role to Core
adds it to the loop, so the two cannot fall out of step.
*/
function rolesForEveryProviderRole(
    build: (role: ProviderRole) => ControlApiProviderRoleAssignment
): Record<ProviderRole, ControlApiProviderRoleAssignment> {
    const assigned = {} as Record<ProviderRole, ControlApiProviderRoleAssignment>;
    for (const role of PROVIDER_ROLES) assigned[role] = build(role);
    return assigned;
}

/**
Every declared delegated agent role this provider can serve, with its model choice.
*/
function agentModelsView(provider: string, priorities: ControlApiProviderRecord["priorities"]): ControlApiProviderRecord["agentModels"] {
    const servesSubagents = priorities.some(({ tier }) => tier === "subagent");
    if (!servesSubagents) return [];
    return declaredDelegatedRoleNames().map((role) => ({
        role,
        tier: "subagent",
        model: ROUTING_POLICY.agentModelFor(provider, role) ?? null,
        tierModel: ROUTING_POLICY.scopeModel(provider, "subagent") ?? null
    }));
}

/**
A model-API provider's protocol, the host its turns run in, the operator's
choice, and every registered host that speaks the protocol; null for a
provider that runs in its own agent harness.
*/
export function modelApiView(provider: string): ControlApiProviderModelApi | null {
    const modelApi = ROUTING_POLICY.modelApiFor(provider);
    if (!modelApi) return null;
    return {
        api: modelApi.api,
        host: ROUTING_POLICY.modelApiHostFor(provider)?.id ?? null,
        chosenHost: ROUTING_POLICY.chosenModelApiHost(provider),
        hosts: modelApiHostsFor(modelApi.api).map((host) => ({ id: host.id, label: host.label, installed: findAcpExecutor(host.executor) !== null }))
    };
}

function modelApiField(provider: string): { readonly modelApi?: ControlApiProviderModelApi } {
    const view = modelApiView(provider);
    return view ? { modelApi: view } : {};
}

function providersView(now: number, occupancy: AgentOccupancy | null): ControlApiProvidersResponse {
    const names = ROUTING_POLICY.providerIds();
    const health = controlApiProviderHealth(now);
    const providers = names.map((provider) => {
        const route = ROUTES.find((entry) => entry.provider === provider) ?? null;
        const isDisabled = !ROUTING_POLICY.isProviderEnabled(provider);
        const agentLimits = ROUTING_POLICY.limitsFor(provider) ?? null;
        // The catalog that owns this provider's models decides which reasoning
        // levels its assigned models declare.
        const reasoningCatalog = providerReasoningLevels(provider);
        const assignments = Object.fromEntries(PROVIDER_ROLES.map((role) => [role, ROUTING_POLICY.assignmentFor(provider, role)]));
        const links = ROUTING_POLICY.config.providers[provider]?.links;
        const priorities = ROUTING_POLICY.providerScopePriorities(provider);
        const assignedModels: Array<{ tier: ProviderRole; model: string }> = [];
        for (const role of PROVIDER_ROLES) {
            const model = assignments[role]?.model;
            if (model) assignedModels.push({ tier: role, model: model.trim() });
        }
        return {
            id: provider,
            links: {
                usage: links?.usage ?? null,
                documentation: links?.documentation ?? null
            },
            route: route
                ? {
                      baseUrl: route.baseUrl,
                      healthUrl: route.healthUrl ?? null
                  }
                : null,
            credential: {
                envKey: route?.envKey ?? null,
                configured: ROUTING_POLICY.routeCredentialAvailable(route)
            },
            disabled: isDisabled,
            // Derived from PROVIDER_ROLES so a role added to Core cannot be missing
            // from this response.
            roles: rolesForEveryProviderRole((role) => {
                const assignment = assignments[role];
                const assignedModel = assignment?.model ?? null;
                const configuredEffort = assignment?.reasoningEffort ?? null;
                const modelInfo = assignedModel ? catalogReasoning(reasoningCatalog, provider, assignedModel) : undefined;
                const isAgyFixed = isAntigravityProvider(provider) && Boolean(modelEffort(assignedModel ?? ""));
                const effectiveReasoningEffort = isAgyFixed
                    ? modelEffort(assignedModel ?? "")
                    : (configuredEffort ?? modelInfo?.defaultLevel ?? null);
                const isReasoningEffortInForce = !isAgyFixed || configuredEffort === null || configuredEffort === effectiveReasoningEffort;

                return {
                    // An unobserved assignment is reported as "auto" (unset/neutral)
                    // rather than falsely claiming P1 or disabled: the provider still
                    // competes neutrally until the operator assigns an explicit band.
                    priority: isDisabled ? "disabled" : (assignment?.priority ?? "auto"),
                    model: assignedModel,
                    reasoningEffort: configuredEffort,
                    effectiveReasoningEffort,
                    reasoningEffortInForce: isReasoningEffortInForce,
                    // Absent when no catalog describes the model; empty when the
                    // catalog says it has no effort control.
                    ...(modelInfo && { supportedReasoningLevels: modelInfo.supportedLevels }),
                    // A globally disabled provider's roles cannot be edited until it
                    // is enabled again, but their values are preserved.
                    mutable: !isDisabled,
                    // The provider's capability for this role, which the priority alone
                    // does not show: a provider with no delegation path is enabled and
                    // ranked for the orchestrator and still cannot serve it. Reporting
                    // the priority without this is what let an operator disable every
                    // other provider on the strength of a promise the router never kept.
                    canServe: ROUTING_POLICY.providerRoleCapabilityReason(provider, role) === null,
                    cannotServeReason: ROUTING_POLICY.providerRoleCapabilityExplanation(provider, role),
                    convergence: providerRoleConvergence(provider, role)
                };
            }),
            agentLimits,
            occupiedAgentSlots: occupancy ? (occupancy[provider] ?? 0) : null,
            ...modelApiField(provider),
            agentModels: agentModelsView(provider, priorities),
            models: assignedModels,
            priorities,
            orchestratorReasoningEffort: assignments.orchestrator?.reasoningEffort ?? null,
            health: health?.[provider] ?? null,
            routingQuota: ROUTING_POLICY.routingQuota(provider, now),
            reconciliation: providerReconciliationView(provider)
        };
    });
    return {
        schema: CONTROL_API_PROVIDERS_SCHEMA_ID,
        orchestratorTier: "orchestrator",
        quotaAxi: providerQuotaAxiSource.current?.() ?? null,
        tiers: Object.entries(ROUTING_POLICY.effectiveScopeGroups()).map(([tier, groups]) => ({ tier, groups })),
        providers
    } satisfies ControlApiProvidersResponse;
}

function providerModelsView(): ControlApiProviderModelsResponse {
    const discovery = getControlApiProviderModelDiscoverySnapshot();
    if (discovery) return discovery;
    const providers = ROUTING_POLICY.providerIds().map((provider) => ({
        provider,
        discovery: {
            status: "unavailable" as const,
            source: null,
            lastAttemptAt: null,
            reason: "Runtime has not started provider model discovery."
        }
    }));
    return {
        schema: CONTROL_API_PROVIDER_MODEL_DISCOVERY_SCHEMA_ID,
        source: "runtime-provider-discovery",
        providers
    } satisfies ControlApiProviderModelsResponse;
}

function providerVersionsView(): ControlApiProviderVersionsResponse {
    const versions = providerCliVersionSource.current?.();
    if (versions) return versions;
    const providers = ROUTING_POLICY.providerIds().map((provider) => ({
        provider,
        cli: {
            status: "unavailable" as const,
            kind: "not-readable" as const,
            command: null,
            reason: "Runtime has not started provider CLI version discovery.",
            lastAttemptAt: null
        }
    }));
    return {
        schema: CONTROL_API_PROVIDER_VERSIONS_SCHEMA_ID,
        source: CONTROL_API_PROVIDER_VERSIONS_SOURCE,
        providers
    } satisfies ControlApiProviderVersionsResponse;
}

export async function readControlApiProvidersView(now = Date.now()): Promise<ControlApiProvidersResponse> {
    return controlApiProvidersResponseSchema.parse(providersView(now, await controlApiAgentOccupancy()));
}

function readControlApiProviderModelsView(): ControlApiProviderModelsResponse {
    return controlApiProviderModelsResponseSchema.parse(providerModelsView());
}

function readControlApiProviderVersionsView(): ControlApiProviderVersionsResponse {
    return controlApiProviderVersionsResponseSchema.parse(providerVersionsView());
}

export async function readControlApiProviderCatalogSnapshot(now = Date.now()) {
    return providerControlCatalogRpcResponseSchema.parse({
        providers: await readControlApiProvidersView(now),
        models: readControlApiProviderModelsView(),
        versions: readControlApiProviderVersionsView()
    });
}
