import type { AgentRole } from "../agents/types.ts";
import type { RuleSyncValidationIssue } from "../validation/types.ts";

export interface McpServerConfig {
    readonly name: string;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly env?: Record<string, string>;
    readonly defaultToolsApprovalMode?: string;
}

export interface McpTool {
    readonly name: string;
    readonly server: string;
    readonly description?: string;
    readonly inputSchema?: Record<string, unknown>;
}

export interface McpResource {
    readonly uri: string;
    readonly name: string;
    readonly server: string;
    readonly mimeType?: string;
}

export interface McpPrompt {
    readonly name: string;
    readonly server: string;
    readonly description?: string;
}

export type McpServerTransport = "stdio" | "http" | "unknown";

export interface McpTargetOverride {
    readonly target: string;
    readonly enabled: boolean;
    readonly defaultToolsApprovalMode?: string;
    readonly enabledTools?: readonly string[];
}

/**
Safe desired-state summary of one canonical RuleSync MCP declaration.
*/
export interface McpServerDefinition {
    readonly name: string;
    /**
  null means the server exists only in target projections, not in the base list.
  */
    readonly enabled: boolean | null;
    readonly transport: McpServerTransport;
    /**
  Explicit overrides only; a missing target entry carries no inferred state.
  */
    readonly targetOverrides: readonly McpTargetOverride[];
    readonly command?: string;
    readonly args?: readonly string[];
    readonly url?: string;
    readonly envKeys?: readonly string[];
    readonly cwd?: string;
    readonly defaultToolsApprovalMode?: string;
}

/**
The operator-approved catalogue one Runtime home serves.

A backend whose commands are catalogued has two copies of the catalogue: the
proposal in the checkout and the approved copy outside every workspace. The
approved copy is the one the backend serves, so its approval state is the
operator's answer to "which revision is live?".

The states are four because the two reads are independent. An installed copy
with no proposal to compare it against is not pending approval; it is
approved by nobody and known to be running.
*/
export interface McpServerApprovedCatalogue {
    /**
  The Runtime home whose approved copy this is.
  */
    readonly home: string;
    /**
  `approved`: the installed copy is the checkout's proposal.
  `pending`: it is a different revision than the checkout's proposal.
  `unavailable`: no approved copy is installed, so the backend serves none.
  `unknown`: the proposal could not be read, so the two cannot be compared.
  */
    readonly state: "approved" | "pending" | "unavailable" | "unknown";
    /**
  The digest of the approved copy, or null when none is installed.
  */
    readonly approvedDigest: string | null;
    /**
  The digest the checkout proposes, or null when it could not be read.
  */
    readonly proposedDigest: string | null;
    /**
  Where the approved copy lives.
  */
    readonly approvedPath: string;
}

/**
Combined canonical declaration and generated role-exposure projection.
*/
export interface McpServerResource extends McpServerDefinition {
    readonly declared: boolean;
    readonly roles: readonly AgentRole[];
    /**
  The operator-approved catalogues this backend serves, one per Runtime home.
  
  Absent for a backend with no catalogued commands: the declaration says
  nothing about approvals, so the field is absent rather than empty, and a
  reader does not have to tell "no approval exists" from "no approval was
  read".
  */
    readonly approvedCatalogues?: readonly McpServerApprovedCatalogue[] | undefined;
}

/**
The launch configuration of one MCP server, as the declaration states it.

These are the keys that say how a server is started or where it is reached,
and they are the whole of the configuration the applied projection carries.
A target's own override wins over the base declaration for the same key, so
this is what one target would receive for one server.

The shape is deliberately lossless about the launch keys: an applied
projection is compared against this configuration key by key, and a
comparison that cannot see a key cannot see it drift.
*/
export interface McpServerLaunchConfig {
    readonly name: string;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly cwd?: string;
    readonly url?: string;
    readonly bearerTokenEnvVar?: string;
    readonly httpHeaders?: Readonly<Record<string, string>>;
}

/**
The canonical launch configuration for one target.

`valid: null` means the canonical source was not read at all, which is a
different fact from `valid: false`, which means it was read and could not be
applied. Neither ever produces a server list.
*/
export interface RuleSyncMcpLaunchState {
    readonly source: ".rulesync/mcp.jsonc";
    readonly valid: boolean | null;
    readonly issues: readonly RuleSyncValidationIssue[];
    /**
  The target whose configuration this is.
  */
    readonly target: string;
    readonly servers: readonly McpServerLaunchConfig[];
}

export interface RuleSyncMcpState {
    readonly source: ".rulesync/mcp.jsonc";
    readonly valid: boolean | null;
    /**
  Why the source is invalid; empty when it is valid or was not observed.
  
  Required rather than optional so `valid: false` cannot arrive alone. The
  loader knows which server name, or which target's override of which server,
  it could not apply; reporting only the flag sent an operator back into the
  file to re-find a position the system had already located.
  */
    readonly issues: readonly RuleSyncValidationIssue[];
    readonly servers: readonly McpServerDefinition[];
}

/**
Tool grants by MCP server, as the shared gateway publishes them.
*/
export type McpGatewayGrants = Record<string, string[]>;

/**
Secret-free operator view of the optional ChatGPT tunnel ingress.

Tunnel facts only: the gateway's role surfaces, workspace and grants are
published once, on the MCP catalog's `gateway`.
*/
export const CHATGPT_TUNNEL_CONTROL_PATH = "/control/chatgpt-tunnel";
export interface ChatgptTunnelStatus {
    readonly schema: "autodev-chatgpt-tunnel-v2";
    /**
  The compare-and-swap handle every tunnel mutation carries.
  */
    readonly revision: string;
    readonly configured: boolean;
    readonly enabled: boolean;
    readonly ready: boolean;
    /**
  The gateway roles the tunnel publishes as channels, primary role first.
  */
    readonly roles: readonly string[];
    readonly tunnelId: string | null;
}
export type ChatgptTunnelMutation =
    { action: "disable" | "enable" | "forget"; expectedRevision: string } | { action: "rotate"; expectedRevision: string; runtimeKey: string };

/**
Operator-controlled external conversation workspace admissions for the shared
MCP gateway. Never carries signed session grants or raw platform session IDs.
*/
export const EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH = "/control/mcp-gateway/external-workspaces";

export interface ExternalWorkspaceBindingView {
    readonly bindingId: string;
    readonly conversationKey: string;
    readonly role: string;
    readonly workspace: string;
    readonly workspaceLabel: string;
    readonly session: string;
    readonly admittedAt: string;
    readonly expiresAt: string;
    readonly admittedBy: string;
}

export interface PendingExternalWorkspaceRequest {
    readonly conversationKey: string;
    readonly role: string;
    readonly firstSeenAt: string;
    readonly lastSeenAt: string;
    readonly expiresAt: string;
    readonly nominatedProject?: string | undefined;
}

export interface ExternalWorkspaceAdmissionsStatus {
    readonly schema: "autodev-external-workspace-admissions-v1";
    readonly revision: string;
    readonly bindings: readonly ExternalWorkspaceBindingView[];
    readonly pending: readonly PendingExternalWorkspaceRequest[];
}

export type ExternalWorkspaceAdmissionMutation =
    | {
          action: "admit";
          expectedRevision: string;
          conversationKey: string;
          role: string;
          workspace: string;
          rebind?: boolean;
      }
    | {
          action: "revoke";
          expectedRevision: string;
          conversationKey: string;
          role: string;
      };

/**
Operator-visible view and recovery controls for durable ChatGPT web goals.
Never carries raw platform session tokens, signed grants, or permit secrets.
*/
export const CHATGPT_GOALS_CONTROL_PATH = "/control/mcp-gateway/goals";

/**
Operator-initiated diagnostics-only ChatGPT conversation identity verification.
Issues a single-use challenge bound strictly to one browser conversation UUID;
never creates a goal-tab enrollment or authorizes browser mutations.
*/
export const CHATGPT_CONVERSATION_VERIFICATION_CONTROL_PATH = "/control/mcp-gateway/conversation-verification";
export const CHATGPT_CONVERSATION_VERIFICATION_SCHEMA_ID = "autodev-chatgpt-conversation-verification-v1" as const;

export interface ChatgptConversationVerificationRequest {
    readonly conversationId: string;
}

export interface ChatgptConversationVerificationResponse {
    readonly schema: typeof CHATGPT_CONVERSATION_VERIFICATION_SCHEMA_ID;
    readonly verificationId: string;
    readonly browserConversationId: string;
    readonly challenge: string;
    readonly expiresAt: string;
    readonly prompt: string;
}

export type ChatgptGoalStatusView = "open" | "paused" | "blocked" | "completed" | "cancelled";

export type ChatgptGoalCheckSourceView = "gateway_command" | "gateway_xacpx_validator";

export type ChatgptGoalCheckOutcomeView = "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";

/**
One execution the gateway itself observed for a goal (never an agent assertion).
*/
export interface ChatgptGoalObservedCheckView {
    readonly id: string;
    readonly source: ChatgptGoalCheckSourceView;
    readonly name: string;
    /**
  The normalized selection the run covered; absent for a whole-workspace run.
  */
    readonly scope?: string | undefined;
    readonly outcome: ChatgptGoalCheckOutcomeView;
    readonly observedAt: string;
    readonly startedAt?: string | undefined;
    /**
  The Commands task of the one run this check observes.
  */
    readonly executionId?: string | undefined;
    readonly stale: boolean;
    readonly invalidatedAt: string | null;
    readonly detail?: string | undefined;
}

export interface ChatgptGoalObservationReferenceView {
    readonly id: string;
    readonly source: ChatgptGoalCheckSourceView;
    readonly name: string;
    readonly scope?: string | undefined;
    readonly outcome: ChatgptGoalCheckOutcomeView;
    readonly freshness: "fresh" | "stale" | "unverified";
    readonly executionId?: string | undefined;
}

/**
The latest observation of each distinct check: passes, unsettled runs, and
outstanding results completion must explain.
*/
export interface ChatgptGoalEvidenceView {
    readonly passed: readonly ChatgptGoalObservationReferenceView[];
    readonly pending: readonly ChatgptGoalObservationReferenceView[];
    readonly outstanding: readonly ChatgptGoalObservationReferenceView[];
}

/**
A completed goal's record: the agent's assessment of each criterion, marked
`observed` when backed by gateway observations and `asserted` otherwise.
*/
export interface ChatgptGoalCompletionView {
    readonly recordedAt: string;
    readonly summary: string;
    readonly criteria: readonly {
        readonly criterion: string;
        readonly origin: "user" | "agent";
        readonly status: "met" | "not_applicable";
        readonly evidence: string;
        readonly basis: "observed" | "asserted";
        readonly observations: readonly ChatgptGoalObservationReferenceView[];
    }[];
    readonly failures: readonly {
        readonly observation: ChatgptGoalObservationReferenceView;
        readonly explanation: string;
    }[];
    readonly limitations: readonly string[];
    readonly observations: ChatgptGoalEvidenceView;
}

export interface ChatgptGoalCheckpointView {
    readonly revision: number;
    readonly recordedAt: string;
    readonly status: ChatgptGoalStatusView;
    readonly progressPercent: number;
    readonly progressSummary: string;
    readonly remainingWorkCount: number;
    readonly passedCheckCount: number;
    readonly fingerprint: string;
}

export interface ChatgptGoalDispatchAttemptView {
    readonly dispatchId: string;
    readonly revision: number;
    readonly mode: "user_confirmed" | "automatic";
    readonly status: "pending" | "claimed" | "acknowledged" | "ambiguous" | "denied" | "expired" | "cancelled";
    readonly progressFingerprint?: string | undefined;
    readonly requestedAt: string;
    readonly claimedAt: string | null;
    readonly settledAt: string | null;
    readonly reason: string | null;
    readonly deliveryEvidence?: (typeof CHATGPT_GOAL_DELIVERY_EVIDENCE)[number] | undefined;
}

/**
How a continuation's delivery was established: host/bridge acknowledgment,
operator reconciliation, historical observed-prompt evidence, or the exact
authenticated lookup from the enrolled native conversation.
*/
export const CHATGPT_GOAL_DELIVERY_EVIDENCE = ["acknowledgment", "observed_turn", "authenticated_lookup", "operator"] as const;

/**
Content-free lifecycle of an enrolled ChatGPT tab's latest turn.
*/
export const CHATGPT_GOAL_BROWSER_LIFECYCLES = ["generating", "completed", "cancelled", "inactive", "unknown"] as const;

/**
The browser goal coordinator's per-observation decisions.
*/
export const CHATGPT_GOAL_BROWSER_DECISIONS = [
    "no_goal",
    "goal_not_eligible",
    "binding_unavailable",
    "lifecycle_wait",
    "human_activity",
    "turn_already_continued",
    "work_active",
    "dispatch_refused",
    "dispatched",
    "delivery_observed",
    "delivery_ambiguous",
    "not_sent",
    "turn_cancelled",
    "observation_failed",
    "tab_closed",
    "enrollment_pending",
    "challenge_submitted",
    "enrollment_failed",
    "goal_activated",
    "transport_recovering",
    "enrollment_recovered",
    "transport_suspended"
] as const;

export const CHATGPT_GOAL_BROWSER_RECOVERY_STATES = ["transient_loss", "reconnecting", "re_verifying", "suspended"] as const;

export interface ChatgptGoalBrowserRecoveryView {
    readonly state: (typeof CHATGPT_GOAL_BROWSER_RECOVERY_STATES)[number];
    readonly reason: string;
    readonly since: string;
    readonly attempts: number;
    readonly nextAttemptAt: string | null;
    readonly lastError: string | null;
}

/**
Where an enrollment came from: the operator's diagnostics/recovery command, or
an explicit `/goal` request from the conversation itself.
*/
export const CHATGPT_GOAL_BROWSER_ORIGINS = ["operator", "goal_request"] as const;
export const CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES = ["awaiting_turn_end", "challenge_submitted", "activated", "failed"] as const;

/**
An operator-enrolled ChatGPT browser tab and its verified conversation. Never
carries the raw conversation identity, challenge or settlement token.
*/
export interface ChatgptGoalBrowserTabView {
    readonly enrollmentId: string;
    readonly status: "challenging" | "verified" | "revoked";
    readonly browserConversationId: string;
    readonly conversationKey: string | null;
    readonly role: string | null;
    readonly createdAt: string;
    readonly verifiedAt: string | null;
    readonly revokedAt: string | null;
    readonly revokedReason: string | null;
    readonly inFlightDispatchId: string | null;
    readonly lastDecision: {
        readonly decision: (typeof CHATGPT_GOAL_BROWSER_DECISIONS)[number];
        readonly lifecycle: (typeof CHATGPT_GOAL_BROWSER_LIFECYCLES)[number] | null;
        readonly reason: string;
        readonly observedAt: string;
    } | null;
    readonly origin: (typeof CHATGPT_GOAL_BROWSER_ORIGINS)[number];
    /**
  The `/goal` request held until this tab's identity was verified. Never
  carries the request itself.
  */
    readonly activation: {
        readonly state: (typeof CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES)[number];
        readonly requestedAt: string;
        readonly expiresAt: string;
        readonly settledAt: string | null;
        readonly outcome: string | null;
    } | null;
    readonly recovery?: ChatgptGoalBrowserRecoveryView | null;
}

export interface ChatgptGoalContinuationLivenessView {
    readonly pendingTurnKey: string | null;
    readonly pendingEnrollmentId: string | null;
    readonly pendingSince: string | null;
    readonly prerequisiteIds: readonly string[];
    readonly waitReason: string | null;
    readonly waitDetail: string | null;
    readonly lastObservedAt: string | null;
    readonly lastSettlementAt: string | null;
    readonly lastSettlementSummary: string | null;
    readonly nextRecoveryAction: string | null;
    readonly overdue: boolean;
}

export interface ChatgptGoalProgressEvaluationView {
    readonly recordedAt: string;
    readonly revision: number;
    readonly dispatchId: string | null;
    readonly outcome: "initial" | "advanced" | "no_progress";
    readonly observedProgress: number;
    readonly previousProgress: number;
    readonly consecutiveNoProgress: number;
    readonly reason: string;
    readonly evidenceKinds: readonly ("workspace_mutation" | "delegated_deliverable" | "validation_check")[];
}

export interface ChatgptGoalProgressEvidenceView {
    readonly workspaceMutations: number;
    readonly delegatedDeliverables: number;
    readonly validationChecks: number;
    readonly lastEvaluation: ChatgptGoalProgressEvaluationView | null;
}

export interface ChatgptGoalStopReasonView {
    readonly code: string;
    readonly message: string;
    readonly recordedAt: string;
}

export interface ChatgptGoalOperatorView {
    readonly recordKey: string;
    readonly recordVersion: 1 | 2;
    readonly orphaned: boolean;
    readonly conversationKey: string | null;
    readonly role: string | null;
    readonly workspace: string | null;
    readonly workspaceLabel: string | null;
    readonly revision: number;
    readonly id: string;
    readonly title: string;
    readonly objective: string | null;
    readonly description: string;
    readonly status: ChatgptGoalStatusView;
    readonly acceptanceCriteria: readonly string[];
    readonly userRequirements: readonly string[];
    readonly remainingWork: readonly string[];
    readonly progressPercent: number;
    readonly progressSummary: string;
    readonly reportedEvidence: readonly string[];
    readonly observedChecks: readonly ChatgptGoalObservedCheckView[];
    readonly evidence: ChatgptGoalEvidenceView;
    readonly completion: ChatgptGoalCompletionView | null;
    readonly checkpoints: readonly ChatgptGoalCheckpointView[];
    readonly commandsRecovery: "idle" | "busy" | "unavailable" | null;
    readonly clearBlockedReason: string | null;
    readonly delegatedWork: {
        readonly totalTasks: number;
        /**
        Coordinator tasks whose goal association was never observed (legacy or unattested).
        */
        readonly unobservedTasks: number;
        readonly tasks: readonly {
            readonly taskId: string;
            readonly agent: string;
            readonly role: string;
            readonly status: string;
            readonly updatedAt: string;
        }[];
        /**
        Peer requests attributed to this goal, from their admission provenance.
        */
        readonly peers: {
            readonly total: number;
            /**
            Peer requests whose goal association was never observed (legacy or unattested).
            */
            readonly unobserved: number;
            readonly requests: readonly {
                readonly requestId: string;
                readonly target: string;
                readonly status: string;
                readonly updatedAt: string;
            }[];
        };
    } | null;
    readonly budget: {
        readonly maxContinuations: number;
        readonly maxWallTimeMinutes: number;
        readonly maxNoProgressContinuations: number;
    };
    readonly observedUsage: {
        readonly continuationsDispatched: number;
        readonly consecutiveNoProgress: number;
        readonly activeElapsedMs: number;
        readonly lastResumedAt: string | null;
        readonly lastDispatchAt: string | null;
    };
    readonly remainingBudget: {
        readonly continuationsRemaining: number;
        readonly activeElapsedMs: number;
        readonly wallTimeMinutesRemaining: number;
        readonly noProgressContinuationsRemaining: number;
    };
    readonly stopReason: ChatgptGoalStopReasonView | null;
    readonly liveness?: ChatgptGoalContinuationLivenessView | null;
    readonly progressEvidence?: ChatgptGoalProgressEvidenceView | null;
    readonly inFlightDispatch: ChatgptGoalDispatchAttemptView | null;
    readonly recentDispatches: readonly ChatgptGoalDispatchAttemptView[];
    readonly createdAt: string;
    readonly updatedAt: string;
}

export const CHATGPT_GOAL_PROBE_BRIDGE_OUTCOMES = ["acknowledged", "denied", "ambiguous", "not_sent"] as const;

export const CHATGPT_GOAL_PROBE_AMBIGUITY_REASONS = [
    "acknowledgment_timeout",
    "host_reported_failure",
    "malformed_reply",
    "resource_teardown",
    "tool_cancelled"
] as const;

export type ChatgptGoalProbeAmbiguity =
    { readonly reason: (typeof CHATGPT_GOAL_PROBE_AMBIGUITY_REASONS)[number] } | { readonly reason: "rpc_error"; readonly rpcErrorCode: number };

export interface ChatgptGoalProbeEvidence {
    readonly probeId: string;
    readonly role: string;
    readonly issuedAt: string;
    readonly expiresAt: string;
    readonly claimedAt: string | null;
    readonly reportExpiresAt?: string;
    readonly widgetResourceUri?: string;
    readonly widgetBridgeOutcome: "not_observed" | (typeof CHATGPT_GOAL_PROBE_BRIDGE_OUTCOMES)[number];
    readonly widgetBridgeAmbiguity?: ChatgptGoalProbeAmbiguity;
    readonly widgetReportedAt?: string;
    readonly hostDelivery: "not_observed";
}

export interface ChatgptGoalsStatus {
    readonly schema: "autodev-chatgpt-goals-v1";
    readonly observedAt: string;
    readonly automaticContinuationTransport: "unqualified" | "qualified" | "unavailable";
    readonly userConfirmedContinuationTransport: "configured" | "unavailable" | "unknown";
    readonly userConfirmedContinuationRoles: readonly string[];
    readonly diagnosticProbes: readonly ChatgptGoalProbeEvidence[] | null;
    readonly browserTabs: readonly ChatgptGoalBrowserTabView[] | null;
    readonly goals: readonly ChatgptGoalOperatorView[];
}

export type ChatgptGoalOperatorMutation =
    | {
          action: "pause" | "resume" | "cancel" | "clear";
          recordKey: string;
          expectedRevision: number;
          reason?: string;
      }
    | {
          action: "reconcile_ambiguous";
          recordKey: string;
          expectedRevision: number;
          dispatchId: string;
          outcome: "acknowledged" | "cancelled";
          reason?: string;
      };
