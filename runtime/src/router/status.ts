import { asRecord, controlApiConcurrencyStatusSchema, controlApiProviderLastFailureSchema } from "@simulatorlife/autodev-core";
import { z } from "zod";

const stringSchema = z.string();
const numberSchema = z.number();
const unknownSchema = z.unknown();
const stringArraySchema = z.array(stringSchema);
const unknownArraySchema = z.array(unknownSchema);
const optionalUnknown = unknownSchema.optional();
const unknownRecord = z.record(stringSchema, unknownSchema);
const numberRecord = z.record(stringSchema, numberSchema);

// Reuse the canonical provider evidence and concurrency-denial field contracts.
// This operational projection preserves null (known absence) and omits only
// unobserved fields, without exposing the producer's historical metadata.
const providerFailureFields = controlApiProviderLastFailureSchema.unwrap().shape;
const routerLastFailureSchema = z
    .object({
        class: providerFailureFields.failureClass.optional(),
        status: providerFailureFields.status.optional()
    })
    .strict()
    .nullable();

export const routerProviderRuntimeStatusSchema = z
    .object({
        orchestratorEnabled: z.boolean().optional(),
        orchestratorCapable: z.boolean().optional(),
        subagentEnabled: z.boolean().optional(),
        status: z.string().optional(),
        orchestratorStatus: z.string().optional(),
        subagentStatus: z.string().optional(),
        routingPriority: z.string().optional(),
        active: z.number().optional(),
        inFlightRequests: z.number().optional(),
        failureStreak: z.number().optional(),
        probeFailureStreak: z.number().optional(),
        lastFailure: routerLastFailureSchema.optional(),
        cooldownRemainingMs: z.number().optional(),
        cooldownResetsAt: z.string().nullable().optional(),
        cooldownKind: z.string().nullable().optional(),
        cooldownFailureClass: z.string().nullable().optional(),
        cooldownUntil: z.string().nullable().optional(),
        lastResortEligible: z.boolean().optional(),
        modelCooldowns: unknownRecord.optional(),
        limits: unknownRecord.optional(),
        effectiveLimits: optionalUnknown,
        effectiveLimit: optionalUnknown,
        liveLimits: optionalUnknown,
        liveLimit: optionalUnknown,
        rateLimit: optionalUnknown,
        configuredModels: optionalUnknown,
        capabilities: optionalUnknown
    })
    .strict();

const routerRoutingSchema = z
    .object({
        enabledOrchestratorProviders: stringArraySchema.optional(),
        enabledSubagentProviders: stringArraySchema.optional(),
        incapableOrchestratorProviders: stringArraySchema.optional(),
        disabledModels: stringArraySchema.optional(),
        providerGroups: z.record(stringSchema, unknownArraySchema).optional(),
        priorities: z.record(stringSchema, unknownRecord).optional()
    })
    .strict();

const routerConcurrencySchema = z
    .object({
        effectivePerSessionLimit: optionalUnknown,
        activeSessions: optionalUnknown,
        activeSubagentThreads: optionalUnknown,
        denials: optionalUnknown,
        denialsByReason: unknownRecord.optional(),
        lastDenial: controlApiConcurrencyStatusSchema.unwrap().shape.lastDenial,
        processFallbackEnforcement: optionalUnknown,
        processFallbackActiveThreads: optionalUnknown
    })
    .strict();

const routerAgentRuntimeSchema = z
    .object({
        schema: optionalUnknown,
        canonicalLiveCount: optionalUnknown,
        byState: optionalUnknown,
        liveByKind: optionalUnknown,
        liveByRole: optionalUnknown,
        liveByOrigin: optionalUnknown,
        liveByProvider: optionalUnknown,
        liveByModel: optionalUnknown,
        liveByWorkspace: optionalUnknown,
        missingProvider: optionalUnknown,
        missingModel: optionalUnknown,
        slotVsAgent: optionalUnknown,
        reconciledWithConcurrency: optionalUnknown
    })
    .strict();

const routerStatusErrorSchema = z
    .object({
        message: optionalUnknown,
        code: optionalUnknown
    })
    .strict();

export const routerRuntimeStatusSchema = z
    .object({
        schema: z.string().optional(),
        router: z.string().optional(),
        pid: z.number().optional(),
        routerInstanceId: z.string().optional(),
        startedAt: z.string().optional(),
        routing: routerRoutingSchema.optional(),
        providers: z.record(stringSchema, routerProviderRuntimeStatusSchema).optional(),
        limits: unknownRecord.optional(),
        concurrency: routerConcurrencySchema.optional(),
        inFlightRequests: numberRecord.optional(),
        liveActivity: z.number().optional(),
        agents: routerAgentRuntimeSchema.optional(),
        error: routerStatusErrorSchema.optional()
    })
    .strict();

export type RouterProviderRuntimeStatus = z.output<typeof routerProviderRuntimeStatusSchema>;
export type RouterRuntimeStatus = z.output<typeof routerRuntimeStatusSchema>;

const RUNTIME_STATUS_KEYS = Object.keys(routerRuntimeStatusSchema.shape);
const ROUTING_KEYS = Object.keys(routerRoutingSchema.shape);
const PROVIDER_RUNTIME_KEYS = Object.keys(routerProviderRuntimeStatusSchema.shape);
const CONCURRENCY_KEYS = Object.keys(routerConcurrencySchema.shape);
const AGENT_RUNTIME_KEYS = Object.keys(routerAgentRuntimeSchema.shape);
const ROUTER_STATUS_ERROR_KEYS = Object.keys(routerStatusErrorSchema.shape);

function selectKeys(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
    return Object.fromEntries(keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));
}

function selectObject(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
    const source = asRecord(value);
    return source ? selectKeys(source, keys) : undefined;
}

function selectProviders(value: unknown): Record<string, RouterProviderRuntimeStatus> | undefined {
    const source = asRecord(value);
    return source
        ? Object.fromEntries(
              Object.entries(source).map(([name, provider]) => {
                  const selected = selectObject(provider, PROVIDER_RUNTIME_KEYS) ?? {};
                  const providerRecord = asRecord(provider);
                  const lastFailure = asRecord(providerRecord?.lastFailure);
                  if (lastFailure) {
                      selected.lastFailure = selectKeys(lastFailure, ["class", "status"]);
                  } else if (providerRecord?.lastFailure === null) {
                      selected.lastFailure = null;
                  } else {
                      delete selected.lastFailure;
                  }
                  return [name, selected as RouterProviderRuntimeStatus];
              })
          )
        : undefined;
}

/**
Select the operational router contract used by CLI consumers.
Historical usage, telemetry, and event data stays in the incumbent dashboard
response until that dashboard is retired; it is never part of this contract.
*/
export function parseRouterRuntimeStatus(value: unknown): RouterRuntimeStatus {
    const source = asRecord(value);
    if (!source) {
        throw new TypeError("Router status response must be a JSON object");
    }

    const status: RouterRuntimeStatus = selectKeys(source, RUNTIME_STATUS_KEYS) as RouterRuntimeStatus;
    const routing = selectObject(source.routing, ROUTING_KEYS);
    const concurrency = selectObject(source.concurrency, CONCURRENCY_KEYS);
    const agents = selectObject(source.agents, AGENT_RUNTIME_KEYS);
    const error = asRecord(source.error);

    if (routing) {
        status.routing = routing as NonNullable<RouterRuntimeStatus["routing"]>;
    }
    const providers = selectProviders(source.providers);
    if (providers) status.providers = providers;
    const limits = asRecord(source.limits);
    if (limits) status.limits = { ...limits };
    if (concurrency) status.concurrency = concurrency;
    const inFlightRequests = asRecord(source.inFlightRequests);
    if (inFlightRequests) {
        status.inFlightRequests = Object.fromEntries(
            Object.entries(inFlightRequests).filter((entry): entry is [string, number] => typeof entry[1] === "number")
        );
    }
    if (typeof source.liveActivity === "number") {
        status.liveActivity = source.liveActivity;
    }
    if (agents) status.agents = agents;
    if (error) status.error = selectKeys(error, ROUTER_STATUS_ERROR_KEYS);

    return routerRuntimeStatusSchema.parse(status);
}
