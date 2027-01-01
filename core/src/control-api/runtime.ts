import { z } from "zod";

import { CLIENT_SURFACES } from "../diagnostics/client-surface.ts";
import { xacpxBlockingScopeSchema } from "../diagnostics/recovery.ts";
import { ROUTER_ALLOCATION_VERDICT_STATUSES, type RoutingPolicyState } from "../routing/types.ts";
import { observationSignalInventorySchema } from "../usage/observation-signals.ts";
import { safeAutoDevelopmentSessionId as safeSessionId } from "../usage/session-id.ts";
import { hostPressureReadingSchema } from "./host-pressure.ts";
import { controlApiProviderAgentLimitsSchema, controlApiProviderCooldownSchema, providerRoleAssignmentSchema } from "./providers.ts";
import { reconciliationViewSchema } from "./shared.ts";

/**
Maximum number of source-confirmed live session identities returned by Runtime.
*/
export const CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT = 100;

export const CONTROL_API_CONCURRENCY_SCHEMA_ID = "autodev-control-concurrency-v2" as const;
export const CONTROL_API_ROUTING_SCHEMA_ID = "autodev-control-routing-v1" as const;
export const CONTROL_API_ROUTING_OPERATION_NAME = "get-routing" as const;
export const CONTROL_API_RUNTIME_SCHEMA_ID = "autodev-control-runtime-v3" as const;
export const CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME = "update-runtime-concurrency" as const;

export const routerLifecycleStateSchema = z.enum(["ready", "draining"]);

export const concurrencyLimitSourceSchema = z.enum(["stored_override", "config_file", "default"]);

export const concurrencyConfigFileSourceSchema = z.enum(["default_codex_home", "env_override"]);

const finiteNumberSchema = z.number().refine(Number.isFinite);
const nonNegativeIntSchema = z.number().int().min(0);
const safeNonNegativeIntSchema = z.number().int().min(0).refine(Number.isSafeInteger);

export const controlApiConcurrencyLastDenialSchema = z
    .looseObject({
        requestId: z.string().exactOptional(),
        role: z.string().exactOptional(),
        requestedModel: z.string().exactOptional(),
        reason: z.string().exactOptional(),
        timestamp: z.string().exactOptional()
    })
    .readonly();

export const controlApiConcurrencyStatusSchema = z
    .object({
        scope: z.string().exactOptional(),
        configSource: concurrencyLimitSourceSchema.exactOptional(),
        configFileSource: concurrencyConfigFileSourceSchema.exactOptional(),
        configFileExists: z.boolean().exactOptional(),
        maxConcurrentThreadsPerSession: z.number().nullable().exactOptional(),
        effectivePerSessionLimit: z.number().nullable().exactOptional(),
        activeSubagentThreads: z.number().exactOptional(),
        activeSessions: z.number().exactOptional(),
        denials: z.number().exactOptional(),
        denialsByReason: z.record(z.string(), z.number()).readonly().exactOptional(),
        lastDenial: controlApiConcurrencyLastDenialSchema.nullable().exactOptional(),
        revision: z.number().int().min(1).exactOptional()
    })
    .readonly();

/**
The options for updating the orchestrator concurrency limit.

The limit is explicit Unlimited (`null`) or an integer the Runtime accepts, a
reset returns the limit to the configuration file, and the revision makes the
write a compare-and-swap on the stored limit. A body must ask for one of the
two changes; a body that asks for neither is not a change.
*/
export const controlApiConcurrencyUpdateOptionsSchema = z
    .strictObject({
        maxConcurrentThreadsPerSession: z.number().int().min(0).max(999).nullable().exactOptional(),
        resetToConfigFile: z.boolean().exactOptional(),
        revision: z.number().int().exactOptional()
    })
    .refine((request) => request.resetToConfigFile === true || request.maxConcurrentThreadsPerSession !== undefined, {
        message: "Body must specify maxConcurrentThreadsPerSession or resetToConfigFile."
    });

export const controlApiConcurrencyUpdateResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_CONCURRENCY_SCHEMA_ID),
        concurrency: controlApiConcurrencyStatusSchema,
        reconciliation: reconciliationViewSchema
    })
    .readonly();

const countMapSchema = z.record(z.string(), nonNegativeIntSchema).readonly();
const roleCountMapSchema = z.record(z.string(), countMapSchema).readonly();

export const controlApiLiveAgentCountsSchema = z
    .object({
        count: nonNegativeIntSchema,
        byRole: countMapSchema,
        byProvider: countMapSchema,
        byModel: countMapSchema,
        byWorkspace: countMapSchema,
        byProviderRole: roleCountMapSchema,
        byModelRole: roleCountMapSchema,
        missingProvider: nonNegativeIntSchema,
        missingModel: nonNegativeIntSchema
    })
    .readonly();

export const controlApiLiveSessionStateSchema = z.enum(["active", "tool_wait", "user_wait", "subagent_wait", "resumed"]);

export const clientSurfaceSchema = z.enum(CLIENT_SURFACES);

export const controlApiLiveSessionIdentitySchema = z
    .strictObject({
        sessionId: z.string().refine((sessionId) => safeSessionId(sessionId) === sessionId),
        state: controlApiLiveSessionStateSchema,
        lastActivityAt: safeNonNegativeIntSchema.refine((timestamp) => Number.isFinite(new Date(timestamp).getTime())),
        provider: z.string().min(1).nullable(),
        model: z.string().min(1).nullable(),
        role: z.string().min(1).nullable(),
        clientSurface: clientSurfaceSchema.nullable()
    })
    .readonly();

export const controlApiLiveSessionsSchema = z
    .strictObject({
        identitiesObserved: z.array(controlApiLiveSessionIdentitySchema).max(CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT).readonly(),
        identifiedSessionCount: safeNonNegativeIntSchema,
        partial: z.boolean(),
        unattributedLiveActivityCount: safeNonNegativeIntSchema
    })
    .readonly()
    .refine((value) => {
        const count = value.identitiesObserved.length;
        if (value.identifiedSessionCount < count) return false;
        if (value.partial && (count !== CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT || value.identifiedSessionCount <= count)) {
            return false;
        }
        if (!value.partial && value.identifiedSessionCount !== count) {
            return false;
        }
        let previousSessionId: string | null = null;
        for (const candidate of value.identitiesObserved) {
            if (previousSessionId !== null && candidate.sessionId <= previousSessionId) {
                return false;
            }
            previousSessionId = candidate.sessionId;
        }
        return true;
    });

export const controlApiRuntimeResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_RUNTIME_SCHEMA_ID),
        routerInstanceId: z.string(),
        lifecycle: z
            .object({
                state: routerLifecycleStateSchema,
                draining: z.boolean(),
                changedAt: z.string(),
                activeResponseRequests: finiteNumberSchema
            })
            .readonly(),
        concurrency: controlApiConcurrencyStatusSchema,
        inFlightRequestCount: finiteNumberSchema,
        liveAgents: controlApiLiveAgentCountsSchema.nullable(),
        liveSessions: controlApiLiveSessionsSchema.nullable(),
        /**
  What the Runtime's telemetry observes, and what it cannot observe.

  A panel that counts a signal the Runtime does not publish cannot answer
  with a number: the empty aggregate it would report is a fabrication. The
  declaration is the authority, and an absent declaration says that this
  Runtime declares nothing about its signals -- so a signal it does not
  declare is not counted.
  */
        telemetry: observationSignalInventorySchema.optional(),
        /**
  How busy the whole computer is; absent when the Router's ingress has no
  reading to give.
  */
        hostPressure: hostPressureReadingSchema.optional()
    })
    .readonly();

const roleAssignmentByRoleSchema = z
    .object({
        orchestrator: providerRoleAssignmentSchema.exactOptional(),
        subagent: providerRoleAssignmentSchema.exactOptional()
    })
    .readonly();

const agentModelMapSchema = z.record(z.string(), z.string()).readonly();
const stringListSchema = z.array(z.string()).readonly();

const routingPolicyStateSchema: z.ZodType<RoutingPolicyState> = z
    .object({
        roleAssignments: z.record(z.string(), roleAssignmentByRoleSchema).readonly(),
        disabledProviders: stringListSchema,
        disabledModels: stringListSchema,
        disabledAgentRoles: stringListSchema,
        agentEnablementRevisions: z.record(z.string(), z.number()).readonly(),
        providerLimits: z.record(z.string(), controlApiProviderAgentLimitsSchema).readonly(),
        providerHosts: z.record(z.string(), z.string()).readonly(),
        agentModels: z.record(z.string(), agentModelMapSchema).readonly()
    })
    .readonly();

const routeDefinitionSchema = z
    .object({
        provider: z.string(),
        baseUrl: z.string()
    })
    .readonly();

const cooldownMapSchema = z.record(z.string(), z.unknown()).readonly();

/**
One candidate of one role, as the policy's verdict reads it.
*/
export const controlApiAllocationVerdictSchema = z
    .object({
        provider: z.string(),
        model: z.string().nullable(),
        status: z.enum(ROUTER_ALLOCATION_VERDICT_STATUSES).exclude(["selected"]),
        reason: z.string().nullable(),
        detail: z.string().nullable(),
        cooldown: controlApiProviderCooldownSchema.exactOptional()
    })
    .readonly();

/**
One role's effective allocation verdict: the tier it resolves to and every
candidate the policy considered for it.
*/
export const controlApiAllocationSchema = z
    .object({
        role: z.string(),
        tier: z.string().nullable(),
        candidates: z.array(controlApiAllocationVerdictSchema).readonly()
    })
    .readonly();

/**
A fresh child's policy eligibility and instantaneous advisory capacity.
*/
export const roleEligibilitySnapshotSchema = z
    .object({
        observedAt: z.iso.datetime(),
        role: z.string(),
        tier: z.string().nullable(),
        candidates: z.array(controlApiAllocationVerdictSchema).readonly(),
        roleEnabled: z.boolean(),
        capacityAvailable: z.boolean()
    })
    .strict();

export type RoleEligibilitySnapshot = z.infer<typeof roleEligibilitySnapshotSchema>;

/**
What a coordinator's own unresolved executions mean for a new delegation in
its workspace. `retrying` settles by itself; `independent_work` blocks only
work that overlaps the listed executions; `operator_required` needs the stated
evidence from an operator. An agent can read this but never clear it.
*/
const delegationRecoverySchema = z
    .object({
        delegation: z.enum(["available", "blocked"]),
        disposition: z.enum(["retrying", "independent_work", "operator_required"]),
        reason: z.string().nullable(),
        requiredEvidence: z.string().nullable(),
        nextAttemptAt: z.iso.datetime().nullable(),
        blockerCount: z.number().int().nonnegative(),
        blockers: z.array(xacpxBlockingScopeSchema).readonly()
    })
    .strict();

export type DelegationRecovery = z.infer<typeof delegationRecoverySchema>;

/**
The verdict a delegating coordinator reads: the policy's eligibility for the
role, and the recovery that would refuse the delegation before policy applies.
*/
export const delegatedRoleEligibilitySchema = roleEligibilitySnapshotSchema.extend({ recovery: delegationRecoverySchema.nullable() });

export const controlApiRoutingResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_ROUTING_SCHEMA_ID),
        runtime: routingPolicyStateSchema,
        routes: z.array(routeDefinitionSchema).readonly(),
        cooldowns: cooldownMapSchema,
        concurrency: controlApiConcurrencyStatusSchema.exactOptional(),
        allocation: z.array(controlApiAllocationSchema).readonly()
    })
    .readonly();

export type ControlApiAllocationVerdict = z.infer<typeof controlApiAllocationVerdictSchema>;
export type ControlApiAllocation = z.infer<typeof controlApiAllocationSchema>;

export type ControlApiRoutingResponse = z.infer<typeof controlApiRoutingResponseSchema>;

export type ControlApiConcurrencyLimitSource = z.infer<typeof concurrencyLimitSourceSchema>;
export type ControlApiConcurrencyConfigFileSource = z.infer<typeof concurrencyConfigFileSourceSchema>;
export type ControlApiConcurrencyStatus = z.infer<typeof controlApiConcurrencyStatusSchema>;
export type ControlApiConcurrencyUpdateOptions = z.infer<typeof controlApiConcurrencyUpdateOptionsSchema>;
export type ControlApiConcurrencyUpdateResponse = z.infer<typeof controlApiConcurrencyUpdateResponseSchema>;
export type ControlApiLiveAgentCounts = z.infer<typeof controlApiLiveAgentCountsSchema>;
export type ControlApiLiveSessionState = z.infer<typeof controlApiLiveSessionStateSchema>;
export type ControlApiLiveSessionIdentity = z.infer<typeof controlApiLiveSessionIdentitySchema>;
export type ControlApiLiveSessions = z.infer<typeof controlApiLiveSessionsSchema>;
export type ControlApiRuntimeResponse = z.infer<typeof controlApiRuntimeResponseSchema>;
