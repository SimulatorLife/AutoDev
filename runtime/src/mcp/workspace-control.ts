/**
Gateway-owned workspace and ChatGPT goal lifecycle. No workspace backend, shell
execution, or caller-supplied identity is needed to discover or select an
eligible project.
*/
import path from "node:path";

import { chatgptGoalProbeAmbiguitySchema, isRecord, skillScopeSchema } from "@simulatorlife/autodev-core";
import { Cli, z } from "incur";

import { type ChatgptConversationRoleStore, ROLE_BINDING_CHALLENGE_PATTERN } from "../shared/chatgpt-conversation-roles.ts";
import { errorMessage } from "../shared/error-message.ts";
import { describeRoleAccess } from "../shared/role-access.ts";
import {
    CLEAR_GOAL_TOOL,
    GET_GOAL_TOOL,
    GOAL_CONTINUE_TOOL,
    MCP_SERVER_CODE_GRAPH,
    MCP_SERVER_FILESYSTEM,
    MCP_SERVER_LSP,
    MCP_SERVER_XACPX,
    SET_GOAL_TOOL,
    UPDATE_GOAL_TOOL,
    WORKSPACE_GOAL_TOOL_PREFIX
} from "../shared/tool-names.ts";
import { prepareEnrollmentProof } from "./chatgpt-browser-continuation.ts";
import { type BrowserEnrollmentStore, type HeldGoalEnrollmentResult } from "./chatgpt-browser-enrollments.ts";
import type { BrowserTurnHistoryStore, ChatgptBrowserTabDriver } from "./chatgpt-browser-turns.ts";
import type { ChatgptConversationAliasStore } from "./chatgpt-conversation-aliases.ts";
import {
    createGoalProbePermits,
    GOAL_CONTINUE_BRIDGE_TOOL,
    GOAL_ENROLLMENT_PROOF_TOOL,
    GOAL_UI_CLAIM_TOOL,
    GOAL_UI_HTML,
    GOAL_UI_NAME,
    GOAL_UI_STATUS_TOOL,
    GOAL_UI_TOOL,
    GOAL_UI_URI,
    hasGoalUiResource
} from "./chatgpt-goal-ui.ts";
import {
    chatgptGoalLookupInputSchema,
    type ChatgptGoalProviderBlocker,
    type ChatgptGoalScope,
    type ChatgptGoalStore,
    goalProbeBridgeOutcomeSchema,
    type GoalProbeScope,
    requestContinuationInputSchema
} from "./chatgpt-goals.ts";
import { type FileChangeReport, fileChangeReportSchema, type FileChangeScope } from "./file-change-receipts.ts";
import { gatewayCallStatusSchema, type GatewayLastCall } from "./gateway-observations.ts";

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
const WORKSPACE_CONTROL_INSTRUCTIONS = `AutoDev workspace tools discover and select an eligible project for this authenticated conversation. Use workspace__list_workspaces, workspace__get_workspace, workspace__set_workspace, and workspace__change_workspace for workspace selection; use workspace__bind_role only for its matching role-binding challenge. Conversation goals are provided by the canonical Incur workspace-goals operations: use ${WORKSPACE_GOAL_TOOL_PREFIX}${GET_GOAL_TOOL}, ${WORKSPACE_GOAL_TOOL_PREFIX}${SET_GOAL_TOOL}, ${WORKSPACE_GOAL_TOOL_PREFIX}${UPDATE_GOAL_TOOL}, ${WORKSPACE_GOAL_TOOL_PREFIX}${CLEAR_GOAL_TOOL}, and ${WORKSPACE_GOAL_TOOL_PREFIX}${GOAL_CONTINUE_TOOL}. For browser enrollment, pass enrollmentChallenge to ${WORKSPACE_GOAL_TOOL_PREFIX}${GET_GOAL_TOOL}. The goal widget may call workspace__get_goal_enrollment_proof and workspace__goal_continuation_bridge; do not call these app-only tools directly.`;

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

export function continuationActivityBlocker(activity: WorkspaceScopeActivity | undefined): string | null {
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

// Incur requires an object schema at the command root. Derive its shape from the
// strict action variants, then enforce that same union during Zod parsing and
// publish the alternatives as JSON Schema metadata.
function bridgeInputVariant(schema: z.ZodObject) {
    const { $schema: _dialect, ...variant } = z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" });
    return variant;
}

export const probeBridgeInputSchema = z
    .strictObject({
        ...probeClaimSchema.partial().shape,
        ...probeReportSchema.partial().shape,
        outcome: goalProbeBridgeOutcomeSchema.optional(),
        ambiguity: chatgptGoalProbeAmbiguitySchema.optional()
    })
    .refine((input) => probeBridgeActionSchema.safeParse(input).success, {
        message: "Input must match a probe bridge action."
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
export const goalEnrollmentProofOutputSchema = z.strictObject({
    proofReady: z.literal(true),
    autodevEnrollmentProof: z
        .strictObject({
            enrollmentId: z.string().uuid(),
            token: z.string().min(1),
            extensionId: z.string().min(1),
            expiresAt: z.iso.datetime()
        })
        .optional()
});

const listWorkspaceEntrySchema = z.strictObject({
    id: z.string().optional(),
    name: z.string(),
    workspace: z.string()
});

const listWorkspacesOutputSchema = z.strictObject({
    workspaces: z.array(listWorkspaceEntrySchema)
});

const namesSchema = z.array(z.string());
const lastCallSchema = z.strictObject({ at: z.iso.datetime(), status: gatewayCallStatusSchema });
const grantedServerSchema = z.strictObject({ server: z.string(), tools: namesSchema.optional(), lastCall: lastCallSchema.optional() });
const otherServerSchema = z.strictObject({ server: z.string(), roles: namesSchema });
const grantedSkillSchema = z.strictObject({ name: z.string(), scope: skillScopeSchema.optional(), instructions: z.string().optional() });
const roleAccessSchema = z.strictObject({
    role: z.string(),
    servers: z.array(grantedServerSchema),
    skills: z.array(grantedSkillSchema),
    repositorySkills: z.strictObject({ directory: z.string(), names: namesSchema }).optional(),
    heldByOtherRoles: z.array(otherServerSchema)
});

const getWorkspaceOutputSchema = z.strictObject({
    status: z.enum(["assigned", "unbound"]),
    workspace: z.string().optional(),
    access: roleAccessSchema,
    ...fileChangeReportSchema.shape
});

const assignWorkspaceOutputSchema = z.strictObject({
    status: z.literal("assigned"),
    workspace: z.string()
});

const bindRoleOutputSchema = z.strictObject({
    status: z.literal("bound"),
    role: z.string()
});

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
    .refine((input) => continuationBridgeActionSchema.safeParse(input).success, {
        message: "Input must match a continuation bridge action."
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
        default: {
            return null;
        }
    }
}

const READ_ONLY_MCP_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
} as const;

const WRITE_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false
} as const;

const IDEMPOTENT_WRITE_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
} as const;

const NON_IDEMPOTENT_WRITE_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
} as const;

function enrollmentProofOutput(held: HeldGoalEnrollmentResult): z.output<typeof goalEnrollmentProofOutputSchema> {
    const activation = held.enrollment.activation;
    if (held.proofToken && held.proofTarget && activation?.state === "awaiting_identity") {
        return {
            proofReady: true,
            autodevEnrollmentProof: {
                enrollmentId: held.enrollment.id,
                token: held.proofToken,
                extensionId: held.proofTarget.extensionId,
                expiresAt: activation.expiresAt
            }
        };
    }
    return { proofReady: true };
}

export interface WorkspaceControlOperationsOptions {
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
    /**
    How this role's last call to a server ended, when the gateway saw one.
    */
    readonly lastServerCall?: (server: string) => GatewayLastCall | null;
    /**
    The conversation's file changes whose outcome never came back.
    */
    readonly unconfirmedFileChanges?: (scope: FileChangeScope) => FileChangeReport;
    readonly changeWorkspace: (key: string, role: string, nomination: string, metadata: unknown) => Promise<{ workspace: string; session: string }>;
}

/**
Build the canonical Incur operations for the gateway-owned `workspace` MCP
server. Conversation-scoped workspace selection, role binding, and app-only UI
bridge commands are served directly through `cli.fetch()` by the authenticated
workspace MCP pool and are never mounted on generic CLI/HTTP/OpenAPI surfaces.
*/
export function createWorkspaceControlOperations(options: WorkspaceControlOperationsOptions): Cli.Cli {
    const allowed = new Set(options.tools);
    let cli: Cli.Cli = Cli.create(WORKSPACE_CONTROL_SERVER, {
        version: "1.0.0",
        description: "Gateway-owned workspace selection, role binding, and goal UI bridge operations.",
        mcp: {
            instructions: WORKSPACE_CONTROL_INSTRUCTIONS,
            tools: { discovery: "direct" }
        }
    });

    if (hasGoalUiResource(allowed)) {
        cli = cli.app(GOAL_UI_NAME, {
            uri: GOAL_UI_URI,
            html: GOAL_UI_HTML,
            csp: { connectDomains: [], resourceDomains: [] }
        });
    }

    const execute = async <T>(
        error: (details: { code: string; message: string }) => never,
        mcp: { readonly _meta?: unknown; readonly signal?: AbortSignal } | undefined,
        operation: (key: string, meta: unknown) => T | Promise<T>
    ): Promise<T> => {
        try {
            const meta = mcp?._meta;
            const key = options.conversationKey(meta);
            if (!key) throw new Error("A platform conversation identity is required.");
            return await operation(key, meta);
        } catch (error_: unknown) {
            if (mcp?.signal?.aborted) throw error_;
            return error({
                code: "autodev_workspace_control_failed",
                message: error_ instanceof Error ? error_.message : "Workspace selection failed."
            });
        }
    };

    if (allowed.has("list_workspaces")) {
        cli = cli.command("list-workspaces", {
            description: "Discover eligible project names and paths under the standing external workspace policy. Use set_workspace to select one.",
            options: z.strictObject({}),
            output: listWorkspacesOutputSchema,
            mcp: {
                name: "list_workspaces",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error, mcp }) => execute(error, mcp, () => ({ workspaces: [...options.control.list()] }))
        });
    }

    if (allowed.has("get_workspace")) {
        cli = cli.command("get-workspace", {
            description:
                "Return this conversation's assigned workspace or unbound status, and what its role is granted: servers, tools and skills, and the roles that hold the servers it lacks. The app lists every role's tools, so check here before relying on one. A grant is not evidence that a server works: `lastCall` is when this role last called it since the gateway started, in any workspace, and how that call ended. A server without one has not been tried. To use a listed skill, read its `instructions` file with the filesystem server; a skill without one cannot be read here. `repositorySkills` are the project's own, each at `<directory>/<name>/SKILL.md`. `unconfirmedFileChanges` are this conversation's file changes whose outcome was lost, and whether each path has changed since. Neither a changed path nor a later success shows that one applied; read the file before deciding what to do. Each is kept for a day, and `hasDroppedFileChanges` means there were too many to keep.",
            options: z.strictObject({}),
            output: getWorkspaceOutputSchema,
            mcp: {
                name: "get_workspace",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error, mcp }) =>
                execute(error, mcp, (key) => {
                    const binding = options.control.get(key, options.role);
                    const granted = describeRoleAccess(options.role, binding?.workspace ?? null);
                    const servers = granted.servers.map((entry) => {
                        const lastCall = options.lastServerCall?.(entry.server);
                        return { ...entry, ...(lastCall && { lastCall }) };
                    });
                    const access = { ...granted, servers };
                    if (!binding) return { status: "unbound" as const, access };
                    const { workspace } = binding;
                    const changes = options.unconfirmedFileChanges?.({ conversationKey: key, role: options.role, workspace });
                    return { status: "assigned" as const, workspace, access, ...changes };
                })
        });
    }

    const assertWorkspaceStable = (key: string) => {
        if (options.isWorkspaceChanging?.(key, options.role)) {
            throw new Error("A workspace change is in progress; retry after it settles.");
        }
    };

    const executeForAssignedWorkspace = <T>(
        error: (details: { code: string; message: string }) => never,
        mcp: { readonly _meta?: unknown; readonly signal?: AbortSignal } | undefined,
        operation: (scope: ChatgptGoalScope, meta: unknown) => T | Promise<T>
    ): Promise<T> =>
        execute(error, mcp, (key, meta) => {
            assertWorkspaceStable(key);
            const binding = options.control.get(key, options.role);
            if (!binding) throw new Error("Select a workspace before using goal continuation.");
            return operation({ conversationKey: key, role: options.role, ...binding }, meta);
        });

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
    const executeProbe = <T extends Record<string, unknown>>(
        error: (details: { code: string; message: string }) => never,
        mcp: { readonly _meta?: unknown; readonly signal?: AbortSignal } | undefined,
        operation: (scope: GoalProbeScope, revision: number | null) => T
    ): Promise<T> =>
        execute(error, mcp, (key) => {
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
        });

    if (allowed.has(GOAL_UI_TOOL)) {
        cli = cli.command(GOAL_UI_TOOL.replaceAll("_", "-"), {
            description:
                "Render a harmless MCP Apps follow-up transport diagnostic. No workspace selection is required; do not select or change a workspace for this test. Default manual mode requires a widget click. Use automatic mode only on an explicit user request to test one no-click follow-up, never for a real goal or repeated turns. The host may deny or require consent.",
            options: renderGoalProbeInputSchema,
            output: renderGoalProbeOutputSchema,
            mcp: {
                name: GOAL_UI_TOOL,
                annotations: WRITE_MCP_ANNOTATIONS,
                app: GOAL_UI_NAME
            },
            run: ({ options: input, error, mcp }) =>
                executeProbe(error, mcp, (scope, revision) => {
                    if (input.mode === "manual") return { probeReady: true as const };
                    if (!allowed.has(GOAL_UI_CLAIM_TOOL)) throw new Error("No-click probe authorization is not exposed on this surface.");
                    return {
                        probeReady: true as const,
                        probeMode: "automatic" as const,
                        probePermit: probePermits.issue(scope, revision)
                    };
                })
        });
    }

    if (allowed.has(GOAL_UI_CLAIM_TOOL)) {
        cli = cli.command(GOAL_UI_CLAIM_TOOL.replaceAll("_", "-"), {
            description:
                "Authorize one no-click probe submission or record the probe component's bounded bridge outcome. Only the probe component should call this tool. The report records what the widget observed, and carries no delivery or assistant-turn attestation.",
            options: probeBridgeInputSchema,
            output: probeBridgeOutputSchema,
            mcp: {
                name: GOAL_UI_CLAIM_TOOL,
                annotations: WRITE_MCP_ANNOTATIONS,
                visibility: ["app"]
            },
            run: ({ options: rawInput, error, mcp }) =>
                executeProbe(error, mcp, (scope, revision) => {
                    const input = rawInput as z.output<typeof probeBridgeActionSchema>;
                    if ("settlementToken" in input) {
                        const ambiguity = input.outcome === "ambiguous" ? input.ambiguity : undefined;
                        if (!probePermits.report(scope, input.settlementToken, revision, input.outcome, ambiguity)) {
                            throw new Error("The probe report token is unavailable, expired, or already consumed.");
                        }
                        return { probeOutcomeRecorded: true as const };
                    }
                    const claim = probePermits.claim(scope, input.permit, revision);
                    if (!claim) {
                        throw new Error("Diagnostic permit is unavailable, expired, or already consumed.");
                    }
                    return { probeAuthorized: true as const, ...claim };
                })
        });
    }

    if (allowed.has(GOAL_UI_STATUS_TOOL)) {
        cli = cli.command(GOAL_UI_STATUS_TOOL.replaceAll("_", "-"), {
            description:
                "Report the latest server-observed diagnostic permit state for this authenticated conversation and role. Read-only; no workspace required. Does not claim a permit, send a message, or establish native host delivery.",
            options: goalProbeStatusInputSchema,
            output: goalProbeStatusOutputSchema,
            mcp: {
                name: GOAL_UI_STATUS_TOOL,
                annotations: READ_ONLY_MCP_ANNOTATIONS,
                visibility: ["model"]
            },
            run: ({ error, mcp }) => execute(error, mcp, (key) => probePermits.status(key, options.role))
        });
    }

    if (allowed.has(GOAL_CONTINUE_BRIDGE_TOOL)) {
        cli = cli.command(GOAL_CONTINUE_BRIDGE_TOOL.replaceAll("_", "-"), {
            description:
                "App-only bridge for claiming a single-use goal continuation permit and settling its host ui/message outcome. Only the goal continuation UI may call this tool.",
            options: continuationBridgeInputSchema,
            output: continuationBridgeOutputSchema,
            mcp: {
                name: GOAL_CONTINUE_BRIDGE_TOOL,
                annotations: WRITE_MCP_ANNOTATIONS,
                visibility: ["app"]
            },
            run: ({ options: rawInput, error, mcp }) =>
                executeForAssignedWorkspace<z.output<typeof continuationBridgeOutputSchema>>(error, mcp, async (scope, meta) => {
                    const input = rawInput as z.output<typeof continuationBridgeActionSchema>;
                    if (input.action === "claim") {
                        const activity = await inspectCurrentScopeActivity(scope, meta);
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
                    if (!settled.settled || settled.status === "pending" || settled.status === "expired") {
                        throw new Error("Continuation settlement does not match an active claim.");
                    }
                    return {
                        settled: settled.settled,
                        outcome: settled.status
                    };
                })
        });
    }

    if (allowed.has(GOAL_ENROLLMENT_PROOF_TOOL)) {
        cli = cli.command(GOAL_ENROLLMENT_PROOF_TOOL.replaceAll("_", "-"), {
            description: "App-only browser enrollment proof retrieval. It returns no goal state and cannot request a continuation.",
            options: goalEnrollmentProofInputSchema,
            output: goalEnrollmentProofOutputSchema,
            mcp: {
                name: GOAL_ENROLLMENT_PROOF_TOOL,
                annotations: WRITE_MCP_ANNOTATIONS,
                visibility: ["app"]
            },
            run: ({ options: { enrollmentId }, error, mcp }) =>
                execute(error, mcp, async (conversationKey, meta) => {
                    const enrollments = options.control.browserTabs;
                    const identity = options.conversationIdentity?.(meta);
                    if (!enrollments || !identity) throw new Error("The exact pending enrollment is not available.");
                    const read = () => {
                        const held = enrollments.readPendingProof(conversationKey, options.role, identity, enrollmentId);
                        if (!held) throw new Error("The exact pending enrollment is not available.");
                        return held;
                    };
                    await prepareEnrollmentProof({ enrollments, ...(options.browserDriver && { driver: options.browserDriver }) }, read());
                    return enrollmentProofOutput(read());
                })
        });
    }

    if (allowed.has("bind_role")) {
        cli = cli.command("bind-role", {
            description:
                "Bind this conversation to the AutoDev role named by an `[AutoDev role binding]` message's challenge. Call it only for such a message, and do no other work in that turn.",
            options: z.strictObject({ challenge: z.string().regex(ROLE_BINDING_CHALLENGE_PATTERN) }),
            output: bindRoleOutputSchema,
            mcp: {
                name: "bind_role",
                annotations: NON_IDEMPOTENT_WRITE_MCP_ANNOTATIONS
            },
            run: ({ options: { challenge }, error, mcp }) =>
                execute(error, mcp, (key) => {
                    const roles = options.control.conversationRoles;
                    const binding = roles?.confirm(challenge, key);
                    if (!binding) throw new Error("The role binding challenge is unknown, expired, or already used.");
                    // A delegated binding names the workspace the turn was
                    // admitted to. The gateway authorizes exactly that
                    // workspace, so the worker never selects one and cannot
                    // widen its own scope. A workspace the standing policy
                    // refuses revokes the binding: it authorizes nothing.
                    const delegatedWorkspace = binding.delegation?.workspace;
                    if (delegatedWorkspace !== undefined) {
                        try {
                            options.control.select(key, binding.role, delegatedWorkspace, false);
                        } catch (error_) {
                            roles?.revokeBinding(key);
                            throw new Error(`The delegated workspace could not be authorized: ${errorMessage(error_)}`, { cause: error_ });
                        }
                    }
                    return { status: "bound" as const, role: binding.role };
                })
        });
    }

    for (const [name, change] of [
        ["set_workspace", false],
        ["change_workspace", true]
    ] as const) {
        if (!allowed.has(name)) continue;
        cli = cli.command(name.replaceAll("_", "-"), {
            description: change
                ? "Explicitly switch this conversation to another eligible project after clearing its goal and settling its work. Old task ownership never moves."
                : "Select an eligible project by exact name or absolute directory. Idempotent for the same workspace; never implicitly switches projects.",
            options: z.strictObject({ workspace: z.string().min(1).max(4096) }),
            output: assignWorkspaceOutputSchema,
            mcp: {
                name,
                annotations: IDEMPOTENT_WRITE_MCP_ANNOTATIONS
            },
            run: ({ options: { workspace }, error, mcp }) =>
                execute(error, mcp, async (key, meta) => {
                    // A delegated conversation is bound to the workspace its
                    // delegation names. It cannot select another one, so a
                    // delegated worker cannot move its own tools out of the
                    // scope the coordinator authorized.
                    const delegatedWorkspace = options.control.conversationRoles?.bindingFor(key)?.delegation?.workspace;
                    if (delegatedWorkspace !== undefined && options.control.resolve(workspace) !== delegatedWorkspace) {
                        throw new Error("This conversation is bound to a delegated workspace and cannot select another one.");
                    }
                    const binding = change
                        ? await options.changeWorkspace(key, options.role, workspace, meta)
                        : options.control.select(key, options.role, workspace, false);
                    return { status: "assigned" as const, workspace: binding.workspace };
                })
        });
    }

    return cli;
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
    } else if (server === MCP_SERVER_CODE_GRAPH && tool === "file_dependencies") {
        values = [arguments_.file];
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
