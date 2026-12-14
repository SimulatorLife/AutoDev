/**
Gateway-owned workspace and ChatGPT goal lifecycle. No workspace backend, shell
execution, or caller-supplied identity is needed to discover or select an
eligible project.
*/
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { chatgptGoalProbeAmbiguitySchema, isRecord } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { type ChatgptConversationRoleStore, ROLE_BINDING_CHALLENGE_PATTERN } from "../shared/chatgpt-conversation-roles.ts";
import { declaredDelegatedRoleNames } from "../shared/execution-contract.ts";
import { MCP_SERVER_CODEGRAPHCONTEXT, MCP_SERVER_FILESYSTEM, MCP_SERVER_LSP, MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import { prepareEnrollmentProof } from "./chatgpt-browser-continuation.ts";
import { type BrowserEnrollmentStore, didAcknowledgeBrowserContinuation, type HeldGoalEnrollmentResult } from "./chatgpt-browser-enrollments.ts";
import {
    type BrowserTurnHistoryStore,
    type ChatgptBrowserTabDriver,
    type ChatgptTurnState,
    isChatgptTabGone,
    isChatgptTabUnavailable
} from "./chatgpt-browser-turns.ts";
import type { ChatgptConversationAliasStore } from "./chatgpt-conversation-aliases.ts";
import {
    createGoalProbePermits,
    GOAL_CONTINUE_BRIDGE_TOOL,
    GOAL_ENROLLMENT_PROOF_TOOL,
    GOAL_UI_CLAIM_TOOL,
    GOAL_UI_HTML,
    GOAL_UI_MIME,
    GOAL_UI_NAME,
    GOAL_UI_STATUS_TOOL,
    GOAL_UI_TOOL,
    GOAL_UI_URI,
    goalUiToolMetadata,
    hasGoalUiResource
} from "./chatgpt-goal-ui.ts";
import {
    chatgptGoalLookupInputSchema,
    type ChatgptGoalProviderBlocker,
    type ChatgptGoalScope,
    type ChatgptGoalStore,
    goalProbeBridgeOutcomeSchema,
    GOAL_CONTINUE_TOOL,
    requestContinuationInputSchema,
    type GoalProbeScope
} from "./chatgpt-goals.ts";

export const WORKSPACE_CONTROL_SERVER = "workspace";
export const WORKSPACE_CONTROL_TOOLS = [
    "list_workspaces",
    "get_workspace",
    "set_workspace",
    "change_workspace",
    "bind_role",
    GOAL_CONTINUE_BRIDGE_TOOL,
    GOAL_ENROLLMENT_PROOF_TOOL,
    GOAL_UI_TOOL,
    GOAL_UI_CLAIM_TOOL,
    GOAL_UI_STATUS_TOOL
] as const;

/**
Self-contained server instructions forwarded via MCP `initialize`.
Keep the opening 512 characters self-contained per ChatGPT plugin guidance.
*/
const WORKSPACE_CONTROL_INSTRUCTIONS =
    "AutoDev workspace tools discover and select an eligible project for this authenticated conversation. Use workspace__list_workspaces, workspace__get_workspace, workspace__set_workspace, and workspace__change_workspace for workspace selection; use workspace__bind_role only for its matching role-binding challenge. Conversation goals are provided by the canonical Incur workspace-goals operations: use workspace_goals__get_goal, workspace_goals__set_goal, workspace_goals__update_goal, workspace_goals__clear_goal, and workspace_goals__request_goal_continuation. For browser enrollment, pass enrollmentChallenge to workspace_goals__get_goal. The goal widget may call workspace__get_goal_enrollment_proof and workspace__goal_continuation_bridge; do not call these app-only tools directly.";

export interface WorkspaceControl {
    list(): readonly { id?: string; name: string; workspace: string }[];
    resolve(nomination: string): string;
    get(conversationKey: string, role: string): { workspace: string; session: string } | null;
    readonly goals: ChatgptGoalStore;
    /**
  Verified browser tab enrollments for automatic ordinary Chat continuation.
  */
    readonly browserTabs?: BrowserEnrollmentStore;
    /**
  Durable diagnostics-only conversation identity alias store (independent of
  goal-tab enrollment and browser continuation authority).
  */
    readonly conversationAliases?: ChatgptConversationAliasStore;
    /**
  The role each conversation acts as on the shared ChatGPT surface.
  */
    readonly conversationRoles?: ChatgptConversationRoleStore;
    /**
  Content-free durable journal of browser-observed terminal native turns.
  */
    readonly turnHistory?: BrowserTurnHistoryStore;
    select(
        conversationKey: string,
        role: string,
        nomination: string,
        shouldChange: boolean,
        canChange?: (session: string) => boolean
    ): { workspace: string; session: string };
}

export type InspectWorkspaceScopeActivity = (
    scope: ChatgptGoalScope,
    metadata: unknown,
    options?: { readonly readOnly: true }
) => Promise<WorkspaceScopeActivity> | WorkspaceScopeActivity;

export interface WorkspaceScopeActivity {
    readonly requiresHumanInput?: boolean;
    readonly providerWaitRole?: string;
    readonly providerBlocker?: ChatgptGoalProviderBlocker;
    readonly busy: boolean;
    readonly summary?: string;
    readonly prerequisiteIds?: readonly string[];
    readonly lastSettlementAt?: string | null;
    readonly lastSettlementSummary?: string | null;
}

function continuationActivityBlocker(activity: WorkspaceScopeActivity | undefined): string | null {
    if (!activity) return "Workspace activity could not be verified.";
    if (activity.requiresHumanInput) return activity.summary || "Human input or approval is required before continuing.";
    if (activity.providerWaitRole) return activity.summary || "The required delegated provider is unavailable.";
    return activity.busy ? activity.summary || "Workspace work is still in progress." : null;
}

// Gateway-owned permit stores survive idle backend disposal. Keeping permits
// here prevents a remounted UI or restarted backend from reusing a permit.
const probePermitsByControl = new WeakMap<WorkspaceControl, ReturnType<typeof createGoalProbePermits>>();

export const renderGoalProbeInputSchema = z.strictObject({
    mode: z.enum(["manual", "automatic"]).default("manual")
});

export const renderGoalProbeOutputSchema = z.strictObject({
    probeReady: z.literal(true),
    probeMode: z.literal("automatic").optional(),
    probePermit: z.string().uuid().optional()
});

const probeClaimSchema = z.strictObject({ permit: z.string().uuid(), widgetResourceUri: z.literal(GOAL_UI_URI) });
const probeReportSchema = z.strictObject({
    settlementToken: z.string().uuid(),
    outcome: goalProbeBridgeOutcomeSchema.exclude(["ambiguous"])
});
const ambiguousProbeReportSchema = probeReportSchema.extend({
    outcome: z.literal("ambiguous"),
    ambiguity: chatgptGoalProbeAmbiguitySchema
});
const probeBridgeActionSchema = z.union([probeClaimSchema, probeReportSchema, ambiguousProbeReportSchema]);

// McpServer advertises only object schemas. Include the strict action
// alternatives in the published JSON Schema without widening the runtime parser.
function bridgeInputVariant(schema: z.ZodObject) {
    const { $schema: _dialect, ...variant } = z.toJSONSchema(schema, { target: "draft-7", io: "input" });
    return variant;
}

export const probeBridgeInputSchema = z
    .strictObject({
        ...probeClaimSchema.partial().shape,
        ...probeReportSchema.partial().shape,
        outcome: goalProbeBridgeOutcomeSchema.optional(),
        ambiguity: chatgptGoalProbeAmbiguitySchema.optional()
    })
    .meta({ oneOf: [probeClaimSchema, probeReportSchema, ambiguousProbeReportSchema].map(bridgeInputVariant) });

export const probeBridgeOutputSchema = z.strictObject({
    probeAuthorized: z.literal(true).optional(),
    probeId: z.string().uuid().optional(),
    settlementToken: z.string().uuid().optional(),
    probeOutcomeRecorded: z.literal(true).optional()
});

export const goalProbeStatusInputSchema = z.strictObject({});

export const goalProbeStatusOutputSchema = z.strictObject({
    status: z.enum(["not_observed", "issued", "claimed", "expired", "invalidated"]),
    probeId: z.string().uuid().optional(),
    widgetResourceUri: z.string().optional(),
    hostDelivery: z.literal("not_observed"),
    widgetBridgeOutcome: z.enum(["not_observed", ...goalProbeBridgeOutcomeSchema.options]),
    widgetBridgeAmbiguity: chatgptGoalProbeAmbiguitySchema.optional(),
    widgetReportedAt: z.iso.datetime().optional(),
    issuedAt: z.iso.datetime().optional(),
    expiresAt: z.iso.datetime().optional(),
    reportExpiresAt: z.iso.datetime().optional(),
    claimedAt: z.iso.datetime().nullable().optional()
});

export const goalEnrollmentProofInputSchema = z.strictObject({ enrollmentId: z.string().uuid() });
export const goalEnrollmentProofOutputSchema = z.strictObject({ proofReady: z.literal(true) });

const continuationClaimSchema = z.strictObject({
    action: z.literal("claim"),
    dispatchId: z.string().uuid(),
    permit: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative().safe()
});
const continuationSettlementSchema = z.strictObject({
    action: z.literal("settle"),
    dispatchId: continuationClaimSchema.shape.dispatchId,
    settlementToken: z.string().uuid(),
    outcome: z.enum(["acknowledged", "denied", "ambiguous", "cancelled"]),
    reason: z.string().trim().min(1).max(240).optional()
});
const continuationBridgeActionSchema = z.discriminatedUnion("action", [continuationClaimSchema, continuationSettlementSchema]);

export const continuationBridgeInputSchema = z
    .strictObject({
        ...continuationClaimSchema.partial().shape,
        ...continuationSettlementSchema.partial().shape,
        action: z.enum(["claim", "settle"]),
        dispatchId: continuationClaimSchema.shape.dispatchId
    })
    .meta({ oneOf: [bridgeInputVariant(continuationClaimSchema), bridgeInputVariant(continuationSettlementSchema)] });

export const continuationBridgeOutputSchema = z.strictObject({
    continuationAuthorized: z.boolean().optional(),
    prompt: z.string().optional(),
    settlementToken: z.string().uuid().optional(),
    settled: z.boolean().optional(),
    outcome: z.enum(["claimed", "acknowledged", "denied", "ambiguous", "cancelled"]).nullable().optional()
});

/**
Capture only a current goal incarnation for span correlation. This is
observation, not authorization or proof of a committed transition.
*/
export type GoalControlCallKind = "diagnostic" | "operation";

export function goalControlCallKind(tool: string, arguments_: unknown): GoalControlCallKind | null {
    if (tool === "get_goal") {
        const input = chatgptGoalLookupInputSchema.safeParse(arguments_ === undefined ? {} : arguments_);
        if (!input.success || input.data.enrollmentChallenge !== undefined) return null;
        return input.data.dispatchId === undefined ? "diagnostic" : "operation";
    }
    if (tool === GOAL_CONTINUE_TOOL) return requestContinuationInputSchema.safeParse(arguments_).success ? "operation" : null;
    if (tool === GOAL_CONTINUE_BRIDGE_TOOL) return continuationBridgeActionSchema.safeParse(arguments_).success ? "operation" : null;
    return null;
}

export function goalControlCorrelationId(
    current: {
        readonly revision: number;
        readonly goal: {
            readonly id: string;
            readonly inFlightDispatch: { readonly dispatchId: string } | null;
            readonly recentDispatches: readonly { readonly dispatchId: string }[];
        } | null;
    },
    tool: string,
    arguments_: unknown
): string | null {
    const goal = current.goal;
    if (!goal) return null;
    const ownsDispatch = (dispatchId: string) =>
        goal.inFlightDispatch?.dispatchId === dispatchId || goal.recentDispatches.some((attempt) => attempt.dispatchId === dispatchId);
    switch (tool) {
        case "get_goal": {
            const input = chatgptGoalLookupInputSchema.safeParse(arguments_ === undefined ? {} : arguments_);
            if (!input.success || input.data.enrollmentChallenge !== undefined) return null;
            return input.data.dispatchId === undefined || ownsDispatch(input.data.dispatchId) ? goal.id : null;
        }
        case GOAL_CONTINUE_TOOL: {
            const input = requestContinuationInputSchema.safeParse(arguments_);
            return input.success && input.data.expectedRevision === current.revision ? goal.id : null;
        }
        case GOAL_CONTINUE_BRIDGE_TOOL: {
            const input = continuationBridgeActionSchema.safeParse(arguments_);
            if (!input.success || !ownsDispatch(input.data.dispatchId)) return null;
            return input.data.action === "settle" || input.data.expectedRevision === current.revision ? goal.id : null;
        }
        default:
            return null;
    }
}

function textResult(value: unknown): CallToolResult {
    return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function structuredResult(value: Record<string, unknown>): CallToolResult {
    return { ...textResult(value), structuredContent: value };
}

const withEnrollmentProof = (result: CallToolResult, held: HeldGoalEnrollmentResult): CallToolResult => {
    const activation = held.enrollment.activation;
    if (held.proofToken && held.proofTarget && activation?.state === "awaiting_identity") {
        result._meta = {
            autodevEnrollmentProof: {
                enrollmentId: held.enrollment.id,
                token: held.proofToken,
                extensionId: held.proofTarget.extensionId,
                expiresAt: activation.expiresAt
            }
        };
    }
    return result;
};

export function createWorkspaceControlServer(options: {
    readonly role: string;
    readonly control: WorkspaceControl;
    readonly tools: readonly string[];
    readonly conversationKey: (metadata: unknown) => string | null;
    /**
  The raw authenticated conversation identity, for browser enrollment.
  */
    readonly conversationIdentity?: (metadata: unknown) => string | null;
    readonly browserDriver?: ChatgptBrowserTabDriver;
    readonly isWorkspaceChanging?: (key: string, role: string) => boolean;
    readonly inspectScopeActivity?: InspectWorkspaceScopeActivity;
    readonly changeWorkspace: (key: string, role: string, nomination: string, metadata: unknown) => Promise<{ workspace: string; session: string }>;
}): McpServer {
    const server = new McpServer(
        {
            name: WORKSPACE_CONTROL_SERVER,
            version: "1.0.0"
        },
        { instructions: WORKSPACE_CONTROL_INSTRUCTIONS }
    );
    const allowed = new Set(options.tools);
    const execute = async <T>(
        meta: unknown,
        operation: (key: string) => T | Promise<T>,
        render: (value: T) => CallToolResult = textResult
    ): Promise<CallToolResult> => {
        try {
            const key = options.conversationKey(meta);
            if (!key) throw new Error("A platform conversation identity is required.");
            return render(await operation(key));
        } catch (error) {
            return {
                isError: true,
                content: [
                    {
                        type: "text",
                        text: error instanceof Error ? error.message : "Workspace selection failed."
                    }
                ]
            };
        }
    };
    if (allowed.has("list_workspaces"))
        server.registerTool(
            "list_workspaces",
            {
                description:
                    "Discover eligible project names and paths under the standing external workspace policy. Use set_workspace to select one.",
                inputSchema: z.object({}).strict(),
                annotations: {
                    readOnlyHint: true,
                    destructiveHint: false,
                    openWorldHint: false
                }
            },
            (_arguments, extra) => execute(extra._meta, () => ({ workspaces: options.control.list() }))
        );
    if (allowed.has("get_workspace"))
        server.registerTool(
            "get_workspace",
            {
                description: "Return this conversation's assigned workspace or unbound status.",
                inputSchema: z.object({}).strict(),
                annotations: {
                    readOnlyHint: true,
                    destructiveHint: false,
                    openWorldHint: false
                }
            },
            (_arguments, extra) =>
                execute(extra._meta, (key) => {
                    const binding = options.control.get(key, options.role);
                    return binding ? { status: "assigned", workspace: binding.workspace } : { status: "unbound" };
                })
        );

    const assertWorkspaceStable = (key: string) => {
        if (options.isWorkspaceChanging?.(key, options.role)) {
            throw new Error("A workspace change is in progress; retry after it settles.");
        }
    };

    const executeForAssignedWorkspace = <T>(
        meta: unknown,
        operation: (scope: ChatgptGoalScope) => T | Promise<T>,
        render: (value: T) => CallToolResult = textResult
    ) =>
        execute(
            meta,
            (key) => {
                assertWorkspaceStable(key);
                const binding = options.control.get(key, options.role);
                if (!binding) throw new Error("Select a workspace before using goal continuation.");
                return operation({ conversationKey: key, role: options.role, ...binding });
            },
            render
        );

    const inspectCurrentScopeActivity = async (scope: ChatgptGoalScope, meta: unknown, inspection?: { readonly readOnly: true }) => {
        const activity = await options.inspectScopeActivity?.(scope, meta, inspection);
        const { conversationKey, role, workspace, session } = scope;
        const binding = options.control.get(conversationKey, role);
        if (options.isWorkspaceChanging?.(conversationKey, role) || binding?.workspace !== workspace || binding.session !== session) {
            throw new Error("The workspace binding changed during continuation or verification.");
        }
        return activity;
    };

    const probePermits = probePermitsByControl.get(options.control) ?? createGoalProbePermits(options.control.goals.probeReceipts);
    probePermitsByControl.set(options.control, probePermits);

    // The fixed-message diagnostic cannot execute development work. Require
    // authenticated conversation identity, not a workspace grant. If a binding
    // exists, fence against changes and an active goal exactly as before.
    const executeProbe = <T extends Record<string, unknown>>(meta: unknown, operation: (scope: GoalProbeScope, revision: number | null) => T) =>
        execute(
            meta,
            (key) => {
                assertWorkspaceStable(key);
                const binding = options.control.get(key, options.role);
                if (!binding) {
                    return operation(
                        {
                            conversationKey: key,
                            role: options.role,
                            workspace: null,
                            session: null
                        },
                        null
                    );
                }
                const scope: ChatgptGoalScope = {
                    conversationKey: key,
                    role: options.role,
                    workspace: binding.workspace,
                    session: binding.session
                };
                const current = options.control.goals.get(scope);
                if (current.goal) throw new Error("Clear the current goal before running an isolated transport probe.");
                return operation(scope, current.revision);
            },
            structuredResult
        );

    if (hasGoalUiResource(allowed)) {
        server.registerResource(GOAL_UI_NAME, GOAL_UI_URI, { mimeType: GOAL_UI_MIME }, () => ({
            contents: [
                {
                    uri: GOAL_UI_URI,
                    mimeType: GOAL_UI_MIME,
                    text: GOAL_UI_HTML,
                    _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } }
                }
            ]
        }));
    }

    const registerProbeTools = () => {
        if (allowed.has(GOAL_UI_TOOL)) {
            server.registerTool(
                GOAL_UI_TOOL,
                {
                    description:
                        "Render a harmless MCP Apps follow-up transport diagnostic. No workspace selection is required; do not select or change a workspace for this test. Default manual mode requires a widget click. Use automatic mode only on an explicit user request to test one no-click follow-up, never for a real goal or repeated turns. The host may deny or require consent.",
                    inputSchema: renderGoalProbeInputSchema,
                    outputSchema: renderGoalProbeOutputSchema,
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: false,
                        openWorldHint: false
                    },
                    ...goalUiToolMetadata(GOAL_UI_TOOL)
                },
                ({ mode }, extra) =>
                    executeProbe(extra._meta, (scope, revision) => {
                        if (mode === "manual") return { probeReady: true };
                        if (!allowed.has(GOAL_UI_CLAIM_TOOL)) throw new Error("No-click probe authorization is not exposed on this surface.");
                        return {
                            probeReady: true,
                            probeMode: "automatic",
                            probePermit: probePermits.issue(scope, revision)
                        };
                    })
            );
        }

        if (allowed.has(GOAL_UI_CLAIM_TOOL)) {
            server.registerTool(
                GOAL_UI_CLAIM_TOOL,
                {
                    description:
                        "Authorize one no-click probe submission or record the probe component's bounded bridge outcome. Only the probe component should call this tool. The report records what the widget observed, and carries no delivery or assistant-turn attestation.",
                    inputSchema: probeBridgeInputSchema,
                    outputSchema: probeBridgeOutputSchema,
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: false,
                        openWorldHint: false
                    },
                    _meta: { ui: { visibility: ["app"] } }
                },
                (arguments_, extra) =>
                    executeProbe(extra._meta, (scope, revision) => {
                        const input = probeBridgeActionSchema.parse(arguments_);
                        if ("settlementToken" in input) {
                            const ambiguity = input.outcome === "ambiguous" ? input.ambiguity : undefined;
                            if (!probePermits.report(scope, input.settlementToken, revision, input.outcome, ambiguity)) {
                                throw new Error("The probe report token is unavailable, expired, or already consumed.");
                            }
                            return { probeOutcomeRecorded: true };
                        }
                        const claim = probePermits.claim(scope, input.permit, revision);
                        if (!claim) {
                            throw new Error("Diagnostic permit is unavailable, expired, or already consumed.");
                        }
                        return { probeAuthorized: true, ...claim };
                    })
            );
        }

        if (allowed.has(GOAL_UI_STATUS_TOOL))
            server.registerTool(
                GOAL_UI_STATUS_TOOL,
                {
                    description:
                        "Report the latest server-observed diagnostic permit state for this authenticated conversation and role. Read-only; no workspace required. Does not claim a permit, send a message, or establish native host delivery.",
                    inputSchema: goalProbeStatusInputSchema,
                    outputSchema: goalProbeStatusOutputSchema,
                    annotations: {
                        readOnlyHint: true,
                        destructiveHint: false,
                        openWorldHint: false
                    },
                    _meta: { ui: { visibility: ["model"] } }
                },
                (_arguments, extra) => execute(extra._meta, (key) => probePermits.status(key, options.role), structuredResult)
            );
    };
    registerProbeTools();

    if (allowed.has(GOAL_CONTINUE_BRIDGE_TOOL)) {
        server.registerTool(
            GOAL_CONTINUE_BRIDGE_TOOL,
            {
                description:
                    "App-only bridge for claiming a single-use goal continuation permit and settling its host ui/message outcome. Only the goal continuation UI may call this tool.",
                inputSchema: continuationBridgeInputSchema,
                outputSchema: continuationBridgeOutputSchema,
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    openWorldHint: false
                },
                _meta: { ui: { visibility: ["app"] } }
            },
            (arguments_, extra) =>
                executeForAssignedWorkspace(
                    extra._meta,
                    async (scope) => {
                        const input = continuationBridgeActionSchema.parse(arguments_);
                        if (input.action === "claim") {
                            const activity = await inspectCurrentScopeActivity(scope, extra._meta);
                            const current = options.control.goals.get(scope);
                            if (!current.goal || current.goal.status !== "open" || current.revision !== input.expectedRevision) {
                                throw new Error("Continuation permit is no longer valid for the active goal revision.");
                            }
                            const claimed = options.control.goals.continuationPermits.claim(
                                scope,
                                input.dispatchId,
                                input.permit,
                                input.expectedRevision
                            );
                            if (!claimed) {
                                throw new Error("Continuation permit is unavailable, expired, or already consumed.");
                            }
                            const blocker = continuationActivityBlocker(activity);
                            const settled = options.control.goals.settleContinuationDispatch(scope, {
                                dispatchId: input.dispatchId,
                                ...(blocker ? ({ outcome: "cancelled", reason: blocker } as const) : ({ outcome: "claimed" } as const)),
                                ...(activity?.providerBlocker && { observedProviderBlocker: activity.providerBlocker })
                            });
                            if (blocker) {
                                options.control.goals.continuationPermits.invalidate(scope, { dispatchId: input.dispatchId });
                                throw new Error(blocker);
                            }
                            if (!settled.settlementToken) {
                                const stopReason = options.control.goals.get(scope).goal?.stopReason;
                                throw new Error(stopReason?.message ?? "Continuation dispatch is no longer pending claim.");
                            }
                            return {
                                continuationAuthorized: true,
                                prompt: claimed.prompt,
                                settlementToken: settled.settlementToken
                            };
                        }
                        const settled = options.control.goals.settleContinuationDispatch(scope, {
                            dispatchId: input.dispatchId,
                            outcome: input.outcome,
                            settlementToken: input.settlementToken,
                            ...(input.reason && { reason: input.reason })
                        });
                        if (!settled.settled) {
                            throw new Error("Continuation settlement does not match an active claim.");
                        }
                        return {
                            settled: settled.settled,
                            outcome: settled.status
                        };
                    },
                    structuredResult
                )
        );
    }

    if (allowed.has(GOAL_ENROLLMENT_PROOF_TOOL)) {
        server.registerTool(
            GOAL_ENROLLMENT_PROOF_TOOL,
            {
                description: "App-only browser enrollment proof retrieval. It returns no goal state and cannot request a continuation.",
                inputSchema: goalEnrollmentProofInputSchema,
                outputSchema: goalEnrollmentProofOutputSchema,
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    openWorldHint: false
                },
                _meta: { ui: { visibility: ["app"] } }
            },
            ({ enrollmentId }, extra) =>
                execute(
                    extra._meta,
                    async (conversationKey) => {
                        const enrollments = options.control.browserTabs;
                        const identity = options.conversationIdentity?.(extra._meta);
                        if (!enrollments || !identity) throw new Error("The exact pending enrollment is not available.");
                        const read = () => {
                            const held = enrollments.readPendingProof(conversationKey, options.role, identity, enrollmentId);
                            if (!held) throw new Error("The exact pending enrollment is not available.");
                            return held;
                        };
                        await prepareEnrollmentProof({ enrollments, ...(options.browserDriver && { driver: options.browserDriver }) }, read());
                        return read();
                    },
                    (held) => withEnrollmentProof(structuredResult({ proofReady: true }), held)
                )
        );
    }

    if (allowed.has("bind_role"))
        server.registerTool(
            "bind_role",
            {
                description:
                    "Bind this conversation to the AutoDev role named by an `[AutoDev role binding]` message's challenge. Call it only for such a message, and do no other work in that turn.",
                inputSchema: z.object({ challenge: z.string().regex(ROLE_BINDING_CHALLENGE_PATTERN) }).strict(),
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: false
                }
            },
            ({ challenge }, extra) =>
                execute(extra._meta, (key) => {
                    const binding = options.control.conversationRoles?.confirm(challenge, key);
                    if (!binding) throw new Error("The role binding challenge is unknown, expired, or already used.");
                    return { status: "bound", role: binding.role };
                })
        );

    for (const [name, change] of [
        ["set_workspace", false],
        ["change_workspace", true]
    ] as const) {
        if (!allowed.has(name)) continue;
        server.registerTool(
            name,
            {
                description: change
                    ? "Explicitly switch this conversation to another eligible project after clearing its goal and settling its work. Old task ownership never moves."
                    : "Select an eligible project by exact name or absolute directory. Idempotent for the same workspace; never implicitly switches projects.",
                inputSchema: z.object({ workspace: z.string().min(1).max(4096) }).strict(),
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: false
                }
            },
            ({ workspace }, extra) =>
                execute(extra._meta, async (key) => {
                    const binding = change
                        ? await options.changeWorkspace(key, options.role, workspace, extra._meta)
                        : options.control.select(key, options.role, workspace, false);
                    return { status: "assigned", workspace: binding.workspace };
                })
        );
    }
    return server;
}

/** Only declared workspace-bearing inputs may nominate a first scope.
Never scan arbitrary tool arguments or message text for host paths. */
const FILESYSTEM_PATH_TOOLS = new Set([
    "read_file",
    "read_text_file",
    "read_media_file",
    "write_file",
    "append_file",
    "edit_file",
    "create_directory",
    "list_directory",
    "list_directory_with_sizes",
    "directory_tree",
    "search_files",
    "get_file_info"
]);
const LSP_FILE_TOOLS = new Set([
    "lsp_document_symbols",
    "lsp_goto_definition",
    "lsp_hover",
    "lsp_diagnostics",
    "lsp_file_exports",
    "lsp_file_imports",
    "lsp_find_references"
]);

export function nominatedWorkspacePaths(server: string, tool: string, arguments_: unknown): string[] {
    if (!isRecord(arguments_)) return [];
    let values: unknown[];
    if (server === MCP_SERVER_FILESYSTEM && FILESYSTEM_PATH_TOOLS.has(tool)) {
        values = [arguments_.path];
    } else if (server === MCP_SERVER_FILESYSTEM && tool === "read_multiple_files") {
        values = Array.isArray(arguments_.paths) ? arguments_.paths : [];
    } else if (server === MCP_SERVER_LSP && LSP_FILE_TOOLS.has(tool)) {
        values = [arguments_.file_path];
    } else if (server === MCP_SERVER_CODEGRAPHCONTEXT && ["get_repository_stats", "find_code", "analyze_code_relationships"].includes(tool)) {
        values = [arguments_.repo_path];
    } else if (server === MCP_SERVER_XACPX && tool === "delegate_request") {
        values = [arguments_.workingDirectory];
    } else {
        return [];
    }
    if (
        values.length === 0 ||
        values.length > 64 ||
        !values.every((value): value is string => typeof value === "string" && value.length <= 4096 && path.isAbsolute(value))
    )
        return [];
    return values;
}
