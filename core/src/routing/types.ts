import { z } from "zod";

import {
    type ControlApiProviderCooldown,
    type providerRoleAssignmentSchema,
    providerRolePrioritySchema,
    providerRoleSchema
} from "../control-api/providers.ts";

/**
Request-scoped exact provider, optionally one exact model.
Normal Router enablement, role, quota, availability and capacity rules apply.
*/
export const providerRoutingIntentSchema = z
    .object({
        provider: z
            .string()
            .trim()
            .regex(/^[a-z][a-z0-9-]{0,63}$/u),
        model: z.string().trim().min(1).max(256).optional()
    })
    .strict()
    .transform(({ provider, model }) => ({ provider, ...(model !== undefined && { model }) }));

export type ProviderRoutingIntent = z.infer<typeof providerRoutingIntentSchema>;

/**
The credential a provider's quota evidence must be attributed to.

`generation` is a digest of the credential: it changes when the credential
rotates or the account switches, and it carries neither the credential nor
the account identity. `accountId` names the independently known account,
when available. An opaque credential has a null account ID and requires
provider-specific proof that the collector used the exact captured token.
*/
export interface ProviderCredential {
    readonly accountId: string | null;
    readonly generation: string;
}

/**
The fixed provider roles an operator assigns a provider to.

These are the canonical roles a provider can serve, and they are fixed: a
provider's participation in each is expressed by its priority, not by an
open-ended capability set. `orchestrator` governs the root agent and
`subagent` governs every tier a subagent runs in. A single agent role
(`explorer`, `smart`, ...) can narrow the subagent model further through
`RoutingPolicyState.agentModels`.
*/
export const PROVIDER_ROLES = providerRoleSchema.options;

export type ProviderRole = z.infer<typeof providerRoleSchema>;

/**
Priority a provider holds in a role. `auto` means unset/neutral (no explicit
operator priority band), and `disabled` excludes the provider from the role.
*/
export type ProviderRolePriority = z.infer<typeof providerRolePrioritySchema>;

/**
Whether a value is one of the priorities a provider can hold in a role.

The Core schema is the membership source: a persisted assignment, a submitted
update and an operator-facing control all ask this one schema what a priority
is, so a priority the schema gains is one every consumer accepts and a
priority the schema drops stops being one everywhere at once.
*/
export function isProviderRolePriority(value: unknown): value is ProviderRolePriority {
    return providerRolePrioritySchema.safeParse(value).success;
}

export interface RouteDefinition {
    readonly provider: string;
    readonly baseUrl: string;
}

/**
Why one candidate was refused for a role.

This is the whole vocabulary of refusals the Router's allocation telemetry
and the Control API's effective verdict both publish, so a consumer can
group the two without parsing prose. `selected` is the one member that is
not a refusal: it names the candidate the policy chose.
*/
export const ROUTER_ALLOCATION_REASONS = [
    "selected",
    "intent_mismatch",
    "role_mcp_unavailable",
    "already_attempted",
    "quota_exhausted",
    "rate_limited",
    "cooling_down",
    "agent_limit_per_session",
    "agent_limit_across_sessions",
    "agent_occupancy_unavailable",
    "provider_ineligible",
    "pinned_session_conflict",
    "safe_rejection",
    "reasoning_effort_unsupported",
    "candidate_unavailable"
] as const;

export type RouterAllocationReason = (typeof ROUTER_ALLOCATION_REASONS)[number];

const ROUTER_ALLOCATION_REASON_SET: ReadonlySet<string> = new Set(ROUTER_ALLOCATION_REASONS);

/**
Whether a value is one of the reasons a candidate can be refused for.
*/
export function isAllocationRefusalReason(value: unknown): value is Exclude<RouterAllocationReason, "selected"> {
    return typeof value === "string" && value !== "selected" && ROUTER_ALLOCATION_REASON_SET.has(value);
}

/**
Provider answers that prove the provider did no work.

A request that reached a provider and came back with one of these answers was
refused before the provider began: the model does not exist, or the route
cannot carry the request at all. Another candidate may therefore serve the
request, because there is nothing to reconcile and nothing to replay.

An account refusal is deliberately not one of them. A signed-out account can
be discovered at any point in a turn -- the first call may succeed and the
next may fail -- so it does not prove that the turn did no work, and a turn
that may have done work is never replayed. A refusal that arrives before the
request is submitted settles the outcome on its own, whether it is about the
account, the model or the request.

Every other answer is an unknown outcome: the provider may have done part of
the work before it failed.
*/
export const SAFE_REJECTION_FAILURE_CLASSES = ["invalid_model", "unsupported_request"] as const;

export type SafeRejectionFailureClass = (typeof SAFE_REJECTION_FAILURE_CLASSES)[number];

/**
Whether a provider's answer proves that it refused the request without doing
the work.

This is the evidence a fallback needs before it may serve the same request
from another candidate: the refusal settles the outcome, so the request is
not replayed against a provider that may already have acted on it.
*/
export function isSafeRejectionFailureClass(value: string | null | undefined): value is SafeRejectionFailureClass {
    return value !== null && value !== undefined && (SAFE_REJECTION_FAILURE_CLASSES as readonly string[]).includes(value);
}

export type RouterAllocationOutcome = "selected" | "excluded";

/**
How one candidate stands for a role.

`preferred` is a usable candidate in the best priority band that has one: the
policy balances load between them, so any of them may serve next. `available`
is a usable candidate in a lower band, reached only when no preferred one is
left. `excluded` is one the policy refuses, with a reason. `selected` appears
only in a request's own record and names the candidate that request used.
*/
export const ROUTER_ALLOCATION_VERDICT_STATUSES = ["selected", "preferred", "available", "excluded"] as const;

export type AllocationVerdictStatus = (typeof ROUTER_ALLOCATION_VERDICT_STATUSES)[number];

/**
Whether a value is one candidate's verdict status.
*/
const ALLOCATION_VERDICT_STATUS_SET: ReadonlySet<string> = new Set(ROUTER_ALLOCATION_VERDICT_STATUSES);

export function isAllocationVerdictStatus(value: unknown): value is AllocationVerdictStatus {
    return typeof value === "string" && ALLOCATION_VERDICT_STATUS_SET.has(value);
}

/**
The policy's verdict for one candidate of one role.

The verdict is the same computation the selection path performs, so the
verdict an operator reads is the verdict the policy reached. `detail` is
the prose the policy would put in its refusal message; `reason` is the
stable category a consumer groups by, and is absent for a candidate the
policy did not refuse.
*/
export interface AllocationCandidateVerdict<Status extends AllocationVerdictStatus = AllocationVerdictStatus> {
    readonly provider: string;
    /**
  The model the policy would use for this provider in this role, or `null`
  when the provider never reaches this role and therefore has no model.
  */
    readonly model: string | null;
    readonly status: Status;
    readonly reason: Exclude<RouterAllocationReason, "selected"> | null;
    readonly detail: string | null;
    /**
  The Router's own hold behind the refusal: what failed, whether it covers the
  model or the whole provider, and when it ends. Absent when no hold refused
  the candidate.
  */
    readonly cooldown?: ControlApiProviderCooldown;
}

/**
A candidate's standing before any request is made, when nothing is `selected`.
*/
export type AllocationCandidateStanding = AllocationCandidateVerdict<Exclude<AllocationVerdictStatus, "selected">>;

/**
One role's effective allocation verdict.
*/
export interface AllocationRoleVerdict {
    readonly role: string;
    /**
  The tier the role resolves to, or `null` when the role names no tier.
  */
    readonly tier: string | null;
    readonly candidates: readonly AllocationCandidateStanding[];
}

/**
One provider's assignment for one role: the priority it competes at and the
model it serves that role with. A `disabled` priority keeps its `model` so
re-enabling restores the previous choice instead of forcing it to be re-picked.
*/
export type ProviderRoleAssignment = z.infer<typeof providerRoleAssignmentSchema>;

/**
Provider-wide concurrent-agent limits. `null` means unlimited, which is a
configured choice rather than an absent value — the Console renders it as an
explicit `Unlimited` option rather than an empty field.
*/
export interface ProviderAgentLimits {
    /**
  Max concurrent agents for one session on this provider; `null` is unlimited.
  */
    readonly perSession: number | null;
    /**
  Max concurrent agents across all sessions on this provider; `null` is unlimited.
  */
    readonly acrossSessions: number | null;
}

/**
Operator-controlled routing state persisted by the Runtime router.
*/
export interface RoutingPolicyState {
    /**
  Per-provider, per-role priority and model assignment.
  
  A role is present only when an operator actually assigned it. This is not a
  complete four-role record per provider, and the type used to claim it was:
  `setProviderAssignment` writes one role at a time onto whatever exists for
  that provider, so a provider configured for `subagent` alone carries one key.
  The persisted state file is written from this same live map, so the shape
  that reaches disk is the partial one too — declaring all four roles made
  every reader index a key that need not exist, and nothing failed until a
  consumer did.
  */
    readonly roleAssignments: Readonly<Record<string, Readonly<Partial<Record<ProviderRole, ProviderRoleAssignment>>>>>;
    /**
  Providers disabled globally. This is independent of the per-role
  assignments: disabling a provider suppresses it for every role while
  preserving those assignments, so re-enabling restores the same
  configuration.
  */
    readonly disabledProviders: readonly string[];
    readonly disabledModels: readonly string[];
    /**
  Named AutoDev role aliases disabled at Runtime admission.
  */
    readonly disabledAgentRoles: readonly string[];
    /**
  Monotonic per-role generation for stale-write detection, including ABA changes.
  */
    readonly agentEnablementRevisions: Readonly<Record<string, number>>;
    /**
  Per-provider concurrency limits; absent providers are unconstrained.
  */
    readonly providerLimits: Readonly<Record<string, ProviderAgentLimits>>;
    /**
  The host agent CLI the operator chose per model-API provider; a provider
  absent here runs in its protocol's default host.
  */
    readonly providerHosts: Readonly<Record<string, string>>;
    /**
  Per-provider model preference for individual agent roles (`explorer`,
  `worker`, ...). It wins over the tier's model for that role only; a role
  absent here uses its tier's model.
  */
    readonly agentModels: Readonly<Record<string, Readonly<Record<string, string>>>>;
}
