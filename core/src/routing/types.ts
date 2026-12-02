/**
The fixed provider roles an operator assigns a provider to.

These are the canonical roles a provider can serve, and they are fixed: a
provider's participation in each is expressed by its priority, not by an
open-ended capability set. `orchestrator` governs the root agent and
`subagent` governs every tier a subagent runs in. A single agent role
(`explorer`, `smart`, ...) can narrow the subagent model further through
`RoutingPolicyState.agentModels`.
*/
export const PROVIDER_ROLES = ["orchestrator", "subagent"] as const;

export type ProviderRole = (typeof PROVIDER_ROLES)[number];

/**
Priority a provider holds in a role. `Disabled` is a member of the enum
rather than a separate enablement flag, so a role's participation is one
value: there is no way to hold a priority and be disabled at the same time.
*/
export type ProviderRolePriority = 1 | 2 | 3 | "disabled";

export interface RouteDefinition {
  readonly provider: string;
  readonly pattern: string;
  readonly baseUrl: string;
}

/**
Why one candidate was refused for a role.

This is the whole vocabulary of refusals the Router's allocation telemetry
and the Control API's effective verdict both publish, so a consumer can
group the two without parsing prose. `selected` is the one member that is
not a refusal: it names the candidate the policy chose.
*/
export type RouterAllocationReason =
  | "selected"
  | "intent_mismatch"
  | "role_mcp_unavailable"
  | "already_attempted"
  | "quota_exhausted"
  | "cooling_down"
  | "provider_ineligible"
  | "pinned_session_conflict"
  | "candidate_unavailable";

export type RouterAllocationOutcome = "selected" | "excluded";

/**
Whether one candidate can serve a role right now.

`selected` is the candidate the policy would choose; `available` is one it
could choose but did not, because a higher-ranked candidate was chosen
first; `excluded` is one it refused, with a reason.
*/
export type AllocationVerdictStatus = "selected" | "available" | "excluded";

/**
The policy's verdict for one candidate of one role.

The verdict is the same computation the selection path performs, so the
verdict an operator reads is the verdict the policy reached. `detail` is
the prose the policy would put in its refusal message; `reason` is the
stable category a consumer groups by, and is absent for a candidate the
policy did not refuse.
*/
export interface AllocationCandidateVerdict {
  readonly provider: string;
  /**
  The model the policy would use for this provider in this role, or `null`
  when the provider never reaches this role and therefore has no model.
  */
  readonly model: string | null;
  readonly status: AllocationVerdictStatus;
  readonly reason: Exclude<RouterAllocationReason, "selected"> | null;
  readonly detail: string | null;
}

/**
One role's effective allocation verdict.
*/
export interface AllocationRoleVerdict {
  readonly role: string;
  /**
  The tier the role resolves to, or `null` when the role names no tier.
  */
  readonly tier: string | null;
  readonly candidates: readonly AllocationCandidateVerdict[];
}

/**
One provider's assignment for one role: the priority it competes at and the
model it serves that role with. A `disabled` priority keeps its `model` so
re-enabling restores the previous choice instead of forcing it to be re-picked.
*/
export interface ProviderRoleAssignment {
  readonly priority: ProviderRolePriority;
  readonly model: string | null;
  readonly reasoningEffort?: string | null;
}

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
  readonly roleAssignments: Readonly<
    Record<
      string,
      Readonly<Partial<Record<ProviderRole, ProviderRoleAssignment>>>
    >
  >;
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
  Per-provider model preference for individual agent roles (`explorer`,
  `worker`, ...). It wins over the tier's model for that role only; a role
  absent here uses its tier's model.
  */
  readonly agentModels: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
}
