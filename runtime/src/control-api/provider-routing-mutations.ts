import {
    buildReconciliationView,
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PROVIDER_AGENT_MODEL_PATCH_SCHEMA_ID,
    CONTROL_API_PROVIDER_ENABLED_PATCH_SCHEMA_ID,
    CONTROL_API_PROVIDER_HOST_PATCH_SCHEMA_ID,
    CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_LIMITS_PATCH_SCHEMA_ID,
    CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME,
    CONTROL_API_PROVIDER_ROLE_PATCH_SCHEMA_ID,
    CONTROL_API_PROVIDERS_RESET_OPERATION_NAME,
    CONTROL_API_PROVIDERS_RESET_SCHEMA_ID,
    type ControlApiProviderAgentModelPatchResponse,
    controlApiProviderAgentModelPatchResponseSchema,
    type ControlApiProviderCheckOptions,
    type ControlApiProviderCheckResponse,
    controlApiProviderCheckResponseSchema,
    type ControlApiProviderEnabledPatchResponse,
    controlApiProviderEnabledPatchResponseSchema,
    type ControlApiProviderHostPatchResponse,
    controlApiProviderHostPatchResponseSchema,
    type ControlApiProviderHostUpdateOptions,
    type ControlApiProviderLimitsPatchResponse,
    controlApiProviderLimitsPatchResponseSchema,
    type ControlApiProviderLimitsUpdateOptions,
    type ControlApiProviderRolePatchResponse,
    controlApiProviderRolePatchResponseSchema,
    type ControlApiProvidersResetRequest,
    type ControlApiProvidersResetResponse,
    controlApiProvidersResetResponseSchema,
    isAntigravityProvider,
    isSelectableProviderModelDiscovery,
    type ProviderRole,
    type ProviderRoleAssignment
} from "@simulatorlife/autodev-core";

import { ROUTES, ROUTING_POLICY } from "../router/routing-state.ts";
import { persistRoutingPolicy, serializeRouterStateMutation } from "../router/state-mutation.ts";
import { hasRoleContract } from "../shared/execution-contract.ts";
import {
    classifyProviderRoutingUpdate,
    ProviderRoutingMutationError,
    type ProviderRoutingMutationKind,
    type ProviderRoutingUpdateRequest,
    providerRoutingUpdateSchema,
    type ProviderRoutingUpdateSettings
} from "../shared/provider-routing-contract.ts";
import { createSourceSlot } from "../shared/source-slot.ts";
import { catalogReasoning, getControlApiProviderModelDiscoverySnapshot, modelEffort, providerReasoningLevels } from "./model-catalog.ts";
import { auditMutation, historyForResource } from "./operation-audit.ts";
import { CONTROL_API_PROVIDERS_PATH, modelApiView } from "./provider-catalog.ts";

export { ProviderRoutingMutationError } from "../shared/provider-routing-contract.ts";

export const PROVIDER_CONTROL_AUDIT_ACTIONS = {
    check: "check_provider",
    limits: "patch_provider_limits",
    host: "patch_provider_host",
    reset: "reset_providers",
    routing: "update_provider_routing",
    role: "patch_provider_role",
    agentModel: "patch_provider_agent_model",
    enabled: "patch_provider_enabled"
} as const;

const UNKNOWN_PROVIDER_ERROR = "autodev_control_api_unknown_provider";
const UNKNOWN_PROVIDER_MESSAGE = "Unknown provider.";
const BAD_BODY_ERROR = "autodev_control_api_bad_body";
const PERSISTENCE_ERROR = "autodev_control_api_persistence_failed";
const ROUTING_SYNC_ERROR = "autodev_control_api_provider_routing_sync_failed";
const EMPTY_REASONING_EFFORTS: ReadonlySet<unknown> = new Set([undefined, null, ""]);
const PROVIDER_ROLE_PRIORITIES: ReadonlySet<unknown> = new Set([1, 2, 3, "auto", "disabled"]);

/**
Bind the canonical mutation to the live Router's inventory and persistence owner.
*/
export function createProviderRoutingRpcHandler(readInventory: (role: string) => unknown) {
    return async (request: ProviderRoutingUpdateRequest): Promise<unknown> => {
        const result = await updateProviderRoutingControl({ provider: request.provider, ...request.update }, request.operatorActor, () =>
            Promise.resolve(readInventory(request.inventoryRole))
        );
        return result.data;
    };
}

type ProviderRoutingRequest = ProviderRoutingUpdateSettings & {
    readonly provider: string;
};

export type ProviderRoutingMutationResult<T> =
    | { readonly kind: "inventory"; readonly data: T }
    | { readonly kind: "provider-role"; readonly data: ControlApiProviderRolePatchResponse }
    | { readonly kind: "provider-agent-model"; readonly data: ControlApiProviderAgentModelPatchResponse }
    | { readonly kind: "provider-enabled"; readonly data: ControlApiProviderEnabledPatchResponse };

function isProviderRolePriority(value: unknown): value is ProviderRoleAssignment["priority"] {
    return PROVIDER_ROLE_PRIORITIES.has(value);
}

function isProviderKnown(provider: string): boolean {
    return Object.hasOwn(ROUTING_POLICY.config.providers ?? {}, provider) || ROUTES.some((route) => route.provider === provider);
}

function providerDiscoveryFor(provider: string) {
    return getControlApiProviderModelDiscoverySnapshot()?.providers.find((entry) => entry.provider === provider)?.discovery ?? null;
}

/**
Whether a model is already assigned, or is present in the cached selectable
provider listing and the RoutingPolicy still considers it available.
*/
function isProviderModelChoice(provider: string, model: string, current: string | null): boolean {
    if (model === current) return true;
    const discovery = providerDiscoveryFor(provider);
    return (
        ROUTING_POLICY.isModelAvailableForProvider(provider, model) &&
        isSelectableProviderModelDiscovery(discovery) &&
        discovery.models.some((candidate) => candidate.id === model && candidate.routeability.status === "supported")
    );
}

function updateKind(update: ProviderRoutingRequest, hasOperator: boolean): ProviderRoutingMutationKind | null {
    return hasOperator ? classifyProviderRoutingUpdate(update) : null;
}

function providerResource(provider: string, ...segments: readonly string[]): string {
    return [CONTROL_API_PROVIDERS_PATH, provider, ...segments]
        .map((segment, index) => (index === 0 ? segment : encodeURIComponent(segment)))
        .join("/");
}

/**
The audit detail a provider mutation records: the refusal reason and, for an
applied change, the reconciliation evidence.
*/
interface ProviderRoutingAuditOptions {
    readonly reason?: string;
    readonly reconciliation?: {
        readonly desiredGeneration: string;
        readonly observedGeneration: string | null;
        readonly restartRequired: false;
    };
}

function providerMutationReconciliation(
    resource: string,
    desiredGeneration: string,
    isObserved: boolean
): {
    audit: {
        readonly desiredGeneration: string;
        readonly observedGeneration: string | null;
        readonly restartRequired: false;
    };
    view: ReturnType<typeof buildReconciliationView>;
} {
    const evidence = {
        desiredGeneration,
        observedGeneration: isObserved ? desiredGeneration : null,
        lastApplyAt: new Date().toISOString(),
        lastObservationAt: isObserved ? new Date().toISOString() : null,
        lastError: null
    };
    return {
        audit: {
            desiredGeneration,
            observedGeneration: evidence.observedGeneration,
            restartRequired: false
        },
        view: buildReconciliationView({
            evidence,
            history: historyForResource(resource),
            hasObservation: isObserved
        })
    };
}

function recordMutation(
    actor: string,
    action: string,
    resource: string,
    outcome: "ok" | "denied" | "error",
    changes: Record<string, unknown> | null,
    options: ProviderRoutingAuditOptions = {}
): void {
    auditMutation({
        actor,
        actorVerified: true,
        role: "operator",
        action,
        resource,
        outcome,
        changes,
        ...(options.reason !== undefined && { reason: options.reason }),
        ...options.reconciliation
    });
}

function isProviderRoleRequest(update: ProviderRoutingRequest): update is ProviderRoutingRequest & {
    readonly scope: ProviderRole;
    readonly priority: ProviderRoleAssignment["priority"];
} {
    return update.scope !== undefined && update.priority !== undefined;
}

function isProviderAgentModelRequest(update: ProviderRoutingRequest): update is ProviderRoutingRequest & {
    readonly agentRole: string;
    readonly model: string | null;
} {
    return update.agentRole !== undefined && update.model !== undefined;
}

function isProviderEnabledRequest(update: ProviderRoutingRequest): update is ProviderRoutingRequest & { readonly enabled: boolean } {
    return update.enabled !== undefined;
}

function restorePolicy(snapshot: ReturnType<typeof ROUTING_POLICY.runtimeState>): void {
    try {
        ROUTING_POLICY.restoreRuntimeState(snapshot);
    } catch {
        // Preserve the original mutation failure; the audit record reports it.
    }
}

function invalidRoleAssignmentMessage(): string {
    return 'Provider role body must carry a priority of 1, 2, 3, "auto" or "disabled", an optional reasoningEffort that the assigned model supports, and a model that is null, unchanged from the current assignment, or routeable with a current provider listing or documented declaration.';
}

type ProviderRoutingAudit = (
    outcome: "ok" | "denied" | "error",
    changes: Record<string, unknown> | null,
    options?: ProviderRoutingAuditOptions
) => void;

/**
The reasoning effort a request carries, with the empty forms normalized away.
*/
function normalizedReasoningEffort(rawEffort: string | null | undefined): string | null {
    if (EMPTY_REASONING_EFFORTS.has(rawEffort)) return null;
    return typeof rawEffort === "string" ? rawEffort.trim() : null;
}

/**
Whether the requested effort is one the assigned model actually supports.
*/
function hasValidReasoningEffort(
    reasoningEffort: string | null,
    model: string | null,
    modelInfo: ReturnType<typeof catalogReasoning> | undefined
): boolean {
    if (reasoningEffort === null) return true;
    if (typeof reasoningEffort !== "string" || model === null) return false;
    return modelInfo === undefined || modelInfo.supportedLevels.includes(reasoningEffort);
}

/**
The refusals that stop a provider role change before anything is applied.

Each refusal names the reason the audit records, so the guards live together
and the mutation body only reads the assignment it is about to change.
*/
function assertProviderRoleChangeAllowed(
    provider: string,
    role: ProviderRole,
    priority: ProviderRoleAssignment["priority"],
    model: string | null,
    rawEffort: string | null | undefined,
    reasoningEffort: string | null,
    isReasoningEffortValid: boolean,
    previousModel: string | null,
    audit: ProviderRoutingAudit
): void {
    if (!isReasoningEffortValid || !isProviderRolePriority(priority) || (model !== null && typeof model !== "string")) {
        audit("error", null, { reason: "invalid_body" });
        throw new ProviderRoutingMutationError(BAD_BODY_ERROR, invalidRoleAssignmentMessage());
    }
    if (!isProviderKnown(provider)) {
        audit("error", { priority, model, ...(rawEffort !== undefined && { reasoningEffort }) }, { reason: "unknown_provider" });
        throw new ProviderRoutingMutationError(UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
    }
    if (ROUTING_POLICY.isProviderDisabled(provider)) {
        audit("denied", { priority, model, ...(rawEffort !== undefined && { reasoningEffort }) }, { reason: "provider_disabled" });
        throw new ProviderRoutingMutationError(
            "autodev_control_api_provider_disabled",
            "This provider is disabled. Enable it before changing its roles."
        );
    }
    const capabilityReason = ROUTING_POLICY.providerRoleCapabilityExplanation(provider, role);
    if (capabilityReason !== null && priority !== "disabled") {
        audit("denied", { priority, model, ...(rawEffort !== undefined && { reasoningEffort }) }, { reason: "provider_cannot_delegate" });
        throw new ProviderRoutingMutationError(
            "autodev_control_api_provider_cannot_delegate",
            capabilityReason + " Enable a provider with a delegation path for the " + role + " role instead."
        );
    }
    if (model === null || isProviderModelChoice(provider, model, previousModel)) {
        return;
    }
    audit("error", null, { reason: "invalid_body" });
    throw new ProviderRoutingMutationError(BAD_BODY_ERROR, invalidRoleAssignmentMessage());
}

async function updateProviderRole<T>(
    request: ProviderRoutingRequest & { readonly scope: ProviderRole; readonly priority: ProviderRoleAssignment["priority"] },
    actor: string,
    updateLiveRouting: () => Promise<T>
): Promise<ProviderRoutingMutationResult<T>> {
    const provider = request.provider.toLowerCase();
    const role = request.scope;
    const resource = providerResource(request.provider, "roles", role);
    const priority = request.priority;
    const model = request.model ?? null;
    const rawEffort = request.reasoningEffort;
    const reasoningEffort = normalizedReasoningEffort(rawEffort);
    const reasoningCatalog = providerReasoningLevels(provider);
    const assignedModel = typeof model === "string" ? model : null;
    const modelInfo = assignedModel ? catalogReasoning(reasoningCatalog, provider, assignedModel) : undefined;
    const supportedReasoningLevels = modelInfo?.supportedLevels ?? [];
    const isReasoningEffortValid = hasValidReasoningEffort(reasoningEffort, model, modelInfo);

    const audit = (outcome: "ok" | "denied" | "error", changes: Record<string, unknown> | null, options?: ProviderRoutingAuditOptions) =>
        recordMutation(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.role, resource, outcome, changes, {
            ...(options?.reason && { reason: options.reason }),
            ...(options?.reconciliation && { reconciliation: options.reconciliation })
        });

    const previous = ROUTING_POLICY.assignmentFor(provider, role) ?? null;
    assertProviderRoleChangeAllowed(
        provider,
        role,
        priority,
        model,
        rawEffort,
        reasoningEffort,
        isReasoningEffortValid,
        previous?.model ?? null,
        audit
    );

    const fixedEffort = isAntigravityProvider(provider) ? modelEffort(assignedModel ?? "") : null;
    const effectiveReasoningEffort = fixedEffort ?? reasoningEffort ?? modelInfo?.defaultLevel ?? null;
    const isReasoningEffortInForce = fixedEffort === null || reasoningEffort === null || reasoningEffort === effectiveReasoningEffort;

    const snapshot = ROUTING_POLICY.runtimeState();
    const isClearsAssignment = priority === "auto" && model === null && reasoningEffort === null;
    if (isClearsAssignment) {
        ROUTING_POLICY.clearProviderAssignment(provider, role);
    } else {
        const update: ProviderRoutingUpdateSettings = { scope: role, priority, model, reasoningEffort };
        if (!ROUTING_POLICY.updateProviderSettings(provider, update)) {
            audit("error", null, { reason: "invalid_body" });
            throw new ProviderRoutingMutationError(BAD_BODY_ERROR, invalidRoleAssignmentMessage());
        }
    }
    try {
        await persistRoutingPolicy();
    } catch {
        restorePolicy(snapshot);
        audit("error", { priority, model, ...(rawEffort !== undefined && { reasoningEffort }), previous }, { reason: "persistence_failed" });
        throw new ProviderRoutingMutationError(PERSISTENCE_ERROR, "Provider role change could not be persisted.");
    }

    try {
        await updateLiveRouting();
    } catch {
        audit("error", { priority, model, ...(rawEffort !== undefined && { reasoningEffort }), previous }, { reason: "live_routing_update_failed" });
        throw new ProviderRoutingMutationError(ROUTING_SYNC_ERROR, "Provider role was persisted but live Router state could not be updated.");
    }

    const observed = ROUTING_POLICY.assignmentFor(provider, role) ?? null;
    const desiredGeneration = role + ":" + priority + "/" + (model ?? "none");
    const observedGeneration =
        (observed?.priority ?? "auto") === priority && (observed?.model ?? null) === model && (observed?.reasoningEffort ?? null) === reasoningEffort
            ? desiredGeneration
            : null;
    const appliedAt = new Date().toISOString();
    const auditReconciliation = {
        desiredGeneration,
        observedGeneration,
        restartRequired: false as const
    };
    const reconciliation = buildReconciliationView({
        evidence: {
            desiredGeneration,
            observedGeneration,
            lastApplyAt: appliedAt,
            lastObservationAt: observedGeneration === null ? null : appliedAt,
            lastError: null
        },
        history: historyForResource(resource),
        hasObservation: observedGeneration !== null
    });
    audit("ok", { priority, model, ...(rawEffort !== undefined && { reasoningEffort }), previous }, { reconciliation: auditReconciliation });

    return {
        kind: "provider-role",
        data: controlApiProviderRolePatchResponseSchema.parse({
            schema: CONTROL_API_PROVIDER_ROLE_PATCH_SCHEMA_ID,
            provider,
            role,
            priority,
            model,
            reasoningEffort,
            effectiveReasoningEffort,
            reasoningEffortInForce: isReasoningEffortInForce,
            supportedReasoningLevels,
            previous,
            actor,
            reconciliation
        })
    };
}

async function updateProviderAgentModel<T>(
    request: ProviderRoutingRequest & { readonly agentRole: string; readonly model: string | null },
    actor: string,
    updateLiveRouting: () => Promise<T>
): Promise<ProviderRoutingMutationResult<T>> {
    const provider = request.provider.toLowerCase();
    const role = request.agentRole.trim().toLowerCase();
    const model = request.model;
    const resource = providerResource(request.provider, "agents", role);
    const audit = (outcome: "ok" | "denied" | "error", changes: Record<string, unknown> | null, options?: ProviderRoutingAuditOptions) =>
        recordMutation(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.agentModel, resource, outcome, changes, {
            ...(options?.reason && { reason: options.reason }),
            ...(options?.reconciliation && { reconciliation: options.reconciliation })
        });

    if (!isProviderKnown(provider)) {
        audit("error", null, { reason: "unknown_provider" });
        throw new ProviderRoutingMutationError(UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
    }
    if (role === "orchestrator" || !hasRoleContract(role)) {
        audit("error", null, { reason: "unknown_role" });
        throw new ProviderRoutingMutationError("autodev_control_api_unknown_agent_role", "Unknown agent role.");
    }
    if (ROUTING_POLICY.isProviderDisabled(provider)) {
        audit("error", null, { reason: "provider_disabled" });
        throw new ProviderRoutingMutationError("autodev_control_api_provider_disabled", "Enable the provider before changing its agent models.");
    }

    const previous = ROUTING_POLICY.agentModelFor(provider, role) ?? null;
    if (model !== null && (typeof model !== "string" || !isProviderModelChoice(provider, model, previous))) {
        audit("error", null, { reason: "invalid_body" });
        throw new ProviderRoutingMutationError(
            BAD_BODY_ERROR,
            "Agent model body must carry only a model that is null (use the tier's model), unchanged, or routeable with a current provider listing or documented declaration."
        );
    }

    const snapshot = ROUTING_POLICY.runtimeState();
    if (!ROUTING_POLICY.updateProviderSettings(provider, { agentRole: role, model })) {
        audit("error", null, { reason: "invalid_body" });
        throw new ProviderRoutingMutationError(BAD_BODY_ERROR, "Agent model body is invalid.");
    }
    try {
        await persistRoutingPolicy();
    } catch {
        restorePolicy(snapshot);
        audit("error", { model, previous }, { reason: "persistence_failed" });
        throw new ProviderRoutingMutationError(PERSISTENCE_ERROR, "Agent model change could not be persisted.");
    }

    try {
        await updateLiveRouting();
    } catch {
        audit("error", { model, previous }, { reason: "live_routing_update_failed" });
        throw new ProviderRoutingMutationError(ROUTING_SYNC_ERROR, "Agent model was persisted but live Router state could not be updated.");
    }
    const applied = ROUTING_POLICY.agentModelFor(provider, role) ?? null;
    const reconciliation = providerMutationReconciliation(resource, role + "=" + (model ?? "tier"), applied === model);
    audit("ok", { model, previous }, { reconciliation: reconciliation.audit });

    return {
        kind: "provider-agent-model",
        data: controlApiProviderAgentModelPatchResponseSchema.parse({
            schema: CONTROL_API_PROVIDER_AGENT_MODEL_PATCH_SCHEMA_ID,
            provider,
            role,
            model: applied,
            previous,
            actor,
            reconciliation: reconciliation.view
        })
    };
}

async function updateProviderEnabled<T>(
    request: ProviderRoutingRequest & { readonly enabled: boolean },
    actor: string,
    updateLiveRouting: () => Promise<T>
): Promise<ProviderRoutingMutationResult<T>> {
    const provider = request.provider.toLowerCase();
    const resource = providerResource(request.provider);
    const isDisabled = !request.enabled;
    const audit = (outcome: "ok" | "denied" | "error", changes: Record<string, unknown> | null, options?: ProviderRoutingAuditOptions) =>
        recordMutation(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.enabled, resource, outcome, changes, {
            ...(options?.reason && { reason: options.reason }),
            ...(options?.reconciliation && { reconciliation: options.reconciliation })
        });

    if (!isProviderKnown(provider)) {
        audit("error", null, { reason: "unknown_provider" });
        throw new ProviderRoutingMutationError(UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
    }

    const previous = ROUTING_POLICY.isProviderDisabled(provider);
    const snapshot = ROUTING_POLICY.runtimeState();
    if (!ROUTING_POLICY.updateProviderSettings(provider, { enabled: request.enabled })) {
        audit("error", null, { reason: "invalid_body" });
        throw new ProviderRoutingMutationError(BAD_BODY_ERROR, "Provider enablement body must contain a boolean enabled value.");
    }
    try {
        await persistRoutingPolicy();
    } catch {
        restorePolicy(snapshot);
        audit("error", { disabled: isDisabled, previous }, { reason: "persistence_failed" });
        throw new ProviderRoutingMutationError(PERSISTENCE_ERROR, "Provider enablement change could not be persisted.");
    }

    try {
        await updateLiveRouting();
    } catch {
        audit("error", { disabled: isDisabled, previous }, { reason: "live_routing_update_failed" });
        throw new ProviderRoutingMutationError(ROUTING_SYNC_ERROR, "Provider enablement was persisted but live Router state could not be updated.");
    }
    const isObserved = ROUTING_POLICY.isProviderDisabled(provider) === isDisabled;
    const reconciliation = providerMutationReconciliation(resource, "disabled=" + (isDisabled ? "true" : "false"), isObserved);
    audit("ok", { disabled: isDisabled, previous }, { reconciliation: reconciliation.audit });

    return {
        kind: "provider-enabled",
        data: controlApiProviderEnabledPatchResponseSchema.parse({
            schema: CONTROL_API_PROVIDER_ENABLED_PATCH_SCHEMA_ID,
            provider,
            disabled: isDisabled,
            previous,
            actor,
            reconciliation: reconciliation.view
        })
    };
}

/**
Commit an operation through the main Runtime policy and persistence owner,
then update the XACPX worker's in-memory policy for live routing.
*/
export function updateProviderRoutingControl<T>(
    input: ProviderRoutingRequest,
    operatorActor: string | null | undefined,
    updateLiveRouting: () => Promise<T>
): Promise<ProviderRoutingMutationResult<T>> {
    const parsed = providerRoutingUpdateSchema.safeParse(input);
    if (!parsed.success) {
        throw new ProviderRoutingMutationError(BAD_BODY_ERROR, "Provider routing update is invalid.");
    }

    const { provider } = parsed.data;
    // Zod's output type permits explicit undefined for optional fields. Drop those
    // keys before handing the update to the exact-optional Runtime policy contract.
    const update: ProviderRoutingUpdateSettings = {
        ...(parsed.data.enabled !== undefined && { enabled: parsed.data.enabled }),
        ...(parsed.data.scope !== undefined && { scope: parsed.data.scope }),
        ...(parsed.data.agentRole !== undefined && { agentRole: parsed.data.agentRole }),
        ...(parsed.data.priority !== undefined && { priority: parsed.data.priority }),
        ...(parsed.data.model !== undefined && { model: parsed.data.model }),
        ...(parsed.data.reasoningEffort !== undefined && { reasoningEffort: parsed.data.reasoningEffort })
    };
    const request: ProviderRoutingRequest = { provider, ...update };
    const actor = operatorActor?.trim() ?? "";
    const kind = updateKind(request, actor.length > 0);

    return serializeRouterStateMutation(async () => {
        if (kind === "provider-role" && isProviderRoleRequest(request)) {
            return updateProviderRole(request, actor, updateLiveRouting);
        }
        if (kind === "provider-agent-model" && isProviderAgentModelRequest(request)) {
            return updateProviderAgentModel(request, actor, updateLiveRouting);
        }
        if (kind === "provider-enabled" && isProviderEnabledRequest(request)) {
            return updateProviderEnabled(request, actor, updateLiveRouting);
        }

        const normalizedProvider = provider.toLowerCase();
        if (!isProviderKnown(normalizedProvider)) {
            if (actor) {
                recordMutation(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.routing, providerResource(provider), "error", null, {
                    reason: "unknown_provider"
                });
            }
            throw new ProviderRoutingMutationError(UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
        }

        const snapshot = ROUTING_POLICY.runtimeState();
        if (!ROUTING_POLICY.updateProviderSettings(normalizedProvider, update)) {
            if (actor) {
                recordMutation(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.routing, providerResource(provider), "error", null, { reason: "invalid_body" });
            }
            throw new ProviderRoutingMutationError(BAD_BODY_ERROR, "Provider routing update is invalid.");
        }
        try {
            await persistRoutingPolicy();
        } catch {
            restorePolicy(snapshot);
            if (actor) {
                recordMutation(
                    actor,
                    PROVIDER_CONTROL_AUDIT_ACTIONS.routing,
                    providerResource(provider),
                    "error",
                    { ...update },
                    { reason: "persistence_failed" }
                );
            }
            throw new ProviderRoutingMutationError(PERSISTENCE_ERROR, "Provider routing change could not be persisted.");
        }

        let data: T;
        try {
            data = await updateLiveRouting();
        } catch {
            if (actor) {
                recordMutation(
                    actor,
                    "update_provider_routing",
                    providerResource(provider),
                    "error",
                    { ...update },
                    { reason: "live_routing_update_failed" }
                );
            }
            throw new ProviderRoutingMutationError(ROUTING_SYNC_ERROR, "Provider routing was persisted but live Router state could not be updated.");
        }
        if (actor) {
            recordMutation(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.routing, providerResource(provider), "ok", { ...update });
        }
        return { kind: "inventory", data };
    });
}

export function providerControlOperationAuditResource(operation: string, provider?: string): string {
    return provider === undefined ? CONTROL_API_OPERATIONS_PATH + "/" + operation : providerResource(provider, "operations", operation);
}

function auditProviderControl(
    actor: string,
    action: string,
    resource: string,
    outcome: "ok" | "denied" | "error",
    changes: Record<string, unknown> | null,
    options?: ProviderRoutingAuditOptions
): void {
    recordMutation(actor, action, resource, outcome, changes, {
        ...(options?.reason !== undefined && { reason: options.reason }),
        ...(options?.reconciliation !== undefined && { reconciliation: options.reconciliation })
    });
}

const providerCheckSource = createSourceSlot<(provider: string) => Promise<ControlApiProviderCheckResponse>>();

/**
Bind the live Router probe used by the canonical provider check operation.
*/
export function setControlApiProviderCheckSource(source: ((provider: string) => Promise<ControlApiProviderCheckResponse>) | null): void {
    providerCheckSource.current = source;
}

/**
Reset provider overrides through the shared Router state mutation queue.
*/
export function resetProviderSettings(_request: ControlApiProvidersResetRequest, actor: string): Promise<ControlApiProvidersResetResponse> {
    const resource = providerControlOperationAuditResource(CONTROL_API_PROVIDERS_RESET_OPERATION_NAME);
    return serializeRouterStateMutation(async () => {
        const snapshot = ROUTING_POLICY.runtimeState();
        const cleared = ROUTING_POLICY.resetProviderOverrides();
        try {
            await persistRoutingPolicy();
        } catch {
            try {
                ROUTING_POLICY.restoreRuntimeState(snapshot);
            } catch {
                // Keep the persistence error as the recorded failure.
            }
            auditProviderControl(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.reset, resource, "error", { cleared }, { reason: "persistence_failed" });
            throw new ProviderRoutingMutationError(PERSISTENCE_ERROR, "Provider reset could not be persisted.");
        }

        const reconciliation = providerMutationReconciliation(resource, `cleared=${JSON.stringify(cleared)}`, true);
        auditProviderControl(actor, "reset_providers", resource, "ok", { cleared }, { reconciliation: reconciliation.audit });
        return controlApiProvidersResetResponseSchema.parse({
            schema: CONTROL_API_PROVIDERS_RESET_SCHEMA_ID,
            actor,
            cleared,
            reconciliation: reconciliation.view
        });
    });
}

/**
Update a provider's concurrency limits and persist the shared Router state.
*/
export function updateProviderLimits(request: ControlApiProviderLimitsUpdateOptions, actor: string): Promise<ControlApiProviderLimitsPatchResponse> {
    const provider = request.provider.toLowerCase();
    const resource = providerControlOperationAuditResource(CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME, provider);
    if (!isProviderKnown(provider)) {
        auditProviderControl(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.limits, resource, "error", null, { reason: "unknown_provider" });
        throw new ProviderRoutingMutationError(UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
    }

    return serializeRouterStateMutation(async () => {
        const previous = ROUTING_POLICY.limitsFor(provider) ?? null;
        const next = { perSession: request.perSession, acrossSessions: request.acrossSessions };
        try {
            ROUTING_POLICY.setProviderLimits(provider, next);
            await persistRoutingPolicy();
        } catch {
            try {
                if (previous) ROUTING_POLICY.setProviderLimits(provider, previous);
                else ROUTING_POLICY.clearProviderLimits(provider);
            } catch {
                // Preserve the original failure; the audit record captures it.
            }
            auditProviderControl(actor, "patch_provider_limits", resource, "error", { ...next, previous }, { reason: "persistence_failed" });
            throw new ProviderRoutingMutationError(PERSISTENCE_ERROR, "Provider agent limits change could not be persisted.");
        }

        const applied = ROUTING_POLICY.limitsFor(provider) ?? null;
        const isObserved = applied?.perSession === next.perSession && applied?.acrossSessions === next.acrossSessions;
        const reconciliation = providerMutationReconciliation(resource, `limits=${JSON.stringify(next)}`, isObserved);
        auditProviderControl(actor, "patch_provider_limits", resource, "ok", { ...next, previous }, { reconciliation: reconciliation.audit });
        return controlApiProviderLimitsPatchResponseSchema.parse({
            schema: CONTROL_API_PROVIDER_LIMITS_PATCH_SCHEMA_ID,
            provider,
            agentLimits: applied ?? next,
            previous,
            actor,
            reconciliation: reconciliation.view
        });
    });
}

/**
Choose a registered host that speaks the provider's model API protocol.
*/
export function updateProviderHost(request: ControlApiProviderHostUpdateOptions, actor: string): Promise<ControlApiProviderHostPatchResponse> {
    const provider = request.provider.toLowerCase();
    const host = request.host;
    const resource = providerControlOperationAuditResource(CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME, provider);
    if (!isProviderKnown(provider)) {
        auditProviderControl(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.host, resource, "error", null, { reason: "unknown_provider" });
        throw new ProviderRoutingMutationError(UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
    }

    const modelApi = ROUTING_POLICY.modelApiFor(provider);
    if (!modelApi) {
        auditProviderControl(actor, "patch_provider_host", resource, "error", null, { reason: "not_model_api_provider" });
        throw new ProviderRoutingMutationError(
            "autodev_control_api_not_model_api_provider",
            "This provider runs in its own agent harness; only a model-API provider has a host."
        );
    }
    if (host !== null && modelApiView(provider)?.hosts.every((candidate) => candidate.id !== host)) {
        auditProviderControl(actor, "patch_provider_host", resource, "error", { host }, { reason: "unknown_host" });
        throw new ProviderRoutingMutationError("autodev_control_api_unknown_host", `'${host}' is not a registered ${modelApi.api} host.`);
    }

    return serializeRouterStateMutation(async () => {
        const previous = ROUTING_POLICY.chosenModelApiHost(provider);
        try {
            ROUTING_POLICY.setModelApiHost(provider, host);
            await persistRoutingPolicy();
        } catch {
            try {
                ROUTING_POLICY.setModelApiHost(provider, previous);
            } catch {
                // Preserve the original failure; the audit record captures it.
            }
            auditProviderControl(actor, "patch_provider_host", resource, "error", { host, previous }, { reason: "persistence_failed" });
            throw new ProviderRoutingMutationError(PERSISTENCE_ERROR, "Provider host change could not be persisted.");
        }

        const view = modelApiView(provider)!;
        const reconciliation = providerMutationReconciliation(resource, `host=${String(host)}`, view.chosenHost === host);
        auditProviderControl(actor, "patch_provider_host", resource, "ok", { host, previous }, { reconciliation: reconciliation.audit });
        return controlApiProviderHostPatchResponseSchema.parse({
            schema: CONTROL_API_PROVIDER_HOST_PATCH_SCHEMA_ID,
            provider,
            modelApi: view,
            previous,
            actor,
            reconciliation: reconciliation.view
        });
    });
}

/**
Run the live Router probe and return its current check and discovery results.
*/
export async function runProviderCheck(request: ControlApiProviderCheckOptions, actor: string): Promise<ControlApiProviderCheckResponse> {
    const provider = request.provider.toLowerCase();
    const resource = providerControlOperationAuditResource(CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME, provider);
    if (!isProviderKnown(provider)) {
        auditProviderControl(actor, PROVIDER_CONTROL_AUDIT_ACTIONS.check, resource, "error", null, { reason: "unknown_provider" });
        throw new ProviderRoutingMutationError(UNKNOWN_PROVIDER_ERROR, UNKNOWN_PROVIDER_MESSAGE);
    }
    const source = providerCheckSource.current;
    if (source === null) {
        auditProviderControl(actor, "check_provider", resource, "error", null, { reason: "check_unavailable" });
        throw new ProviderRoutingMutationError("autodev_control_api_provider_check_unavailable", "No router is running to check this provider with.");
    }

    try {
        const result = await source(provider);
        auditProviderControl(actor, "check_provider", resource, "ok", {
            ok: result.check.ok,
            failureClass: result.check.failureClass
        });
        return controlApiProviderCheckResponseSchema.parse(result);
    } catch (error) {
        if (error instanceof ProviderRoutingMutationError) throw error;
        auditProviderControl(actor, "check_provider", resource, "error", null, { reason: "check_failed" });
        throw new ProviderRoutingMutationError("autodev_control_api_provider_check_failed", "The provider check could not be run.");
    }
}
