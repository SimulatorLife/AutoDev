/**
Canonical Incur operations for conversation-scoped workspace goals.

The gateway supplies authenticated workspace control, the role, trusted MCP
conversation metadata, and lifecycle hooks. Mount these definitions in the root
CLI and workspace MCP gateway only when that trusted context is available. The
global Control API omits them because it cannot supply trusted conversation identity.
*/
import path from "node:path";

import { Cli } from "incur";

import {
    type BrowserEnrollmentStore,
    type BrowserTabEnrollment,
    didAcknowledgeBrowserContinuation,
    type GoalEnrollmentRequest,
    type HeldGoalEnrollmentResult
} from "../mcp/chatgpt-browser-enrollments.ts";
import { type ChatgptBrowserTabDriver, type ChatgptTurnState, isChatgptTabGone, isChatgptTabUnavailable } from "../mcp/chatgpt-browser-turns.ts";
import { GOAL_UI_HTML, GOAL_UI_URI } from "../mcp/chatgpt-goal-ui.ts";
import {
    canRequestGoalCompletion,
    type ChatgptGoal,
    chatgptGoalClearToolInputSchema,
    type ChatgptGoalDispatchAttempt,
    chatgptGoalLookupInputSchema,
    chatgptGoalLookupOutputSchema,
    chatgptGoalMutationOutputSchema,
    type ChatgptGoalScope,
    type ChatgptGoalSetInput,
    chatgptGoalStartOutputSchema,
    chatgptGoalStartToolInputSchema,
    type ChatgptGoalStore,
    type ChatgptGoalUpdateOptions,
    chatgptGoalUpdateToolInputSchema,
    computeGoalRemainingBudget,
    GOAL_CONTINUATION_PERMIT_LIMIT,
    GOAL_CONTINUE_TOOL,
    goalChecksRequiringRevision,
    goalRevisionObservationSnapshot,
    requestContinuationInputSchema,
    requestContinuationOutputSchema,
    summarizeGoalEvidence,
    workspaceExclusionKey
} from "../mcp/chatgpt-goals.ts";
import type { WorkspaceRevisionObservation } from "../mcp/command-input-revision.ts";
import type { CommandInputObservationFailure, ExcludedInput } from "../mcp/commands-catalogue.ts";
import type { InspectWorkspaceScopeActivity, WorkspaceControl, WorkspaceScopeActivity } from "../mcp/workspace-control.ts";
import { declaredDelegatedRoleNames } from "../shared/execution-contract.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";

const READ_ONLY_MCP_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
} as const;
const MUTATION_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false
} as const;
const CLEAR_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false
} as const;

export const WORKSPACE_GOAL_SERVER = "workspace-goals";
const GET_GOAL_TOOL = "get_goal";
const SET_GOAL_TOOL = "set_goal";
const UPDATE_GOAL_TOOL = "update_goal";
const CLEAR_GOAL_TOOL = "clear_goal";
export const WORKSPACE_GOAL_TOOL_NAMES = [GET_GOAL_TOOL, SET_GOAL_TOOL, UPDATE_GOAL_TOOL, CLEAR_GOAL_TOOL, GOAL_CONTINUE_TOOL] as const;

export interface WorkspaceGoalOperationsContext {
    readonly role: string;
    readonly control: WorkspaceControl;
    /**
    Resolves platform-provided or authenticated request metadata only.
    */
    readonly conversationKey: (metadata: unknown) => string | null;
    readonly conversationIdentity?: (metadata: unknown) => string | null;
    readonly browserDriver?: ChatgptBrowserTabDriver;
    readonly isWorkspaceChanging?: (key: string, role: string) => boolean;
    readonly inspectScopeActivity?: InspectWorkspaceScopeActivity;
    readonly observeWorkspaceRevision?: (
        workspace: string,
        signal: AbortSignal,
        excludedInputs: readonly ExcludedInput[]
    ) => Promise<WorkspaceRevisionObservation>;
    readonly requestGoalEnrollment?: (request: GoalEnrollmentRequest) => Promise<HeldGoalEnrollmentResult>;
    /**
    True only when the app-only continuation bridge is granted.
    */
    readonly continuationWidget?: boolean;
    /**
    Authenticated HTTP context when the invocation is not MCP.
    */
    readonly metadataForRequest?: (request: Request) => unknown;
}

function requireContext(context: WorkspaceGoalOperationsContext | undefined): WorkspaceGoalOperationsContext {
    if (!context) throw new Error("Authenticated workspace goal context is unavailable.");
    return context;
}

function requestMetadata(
    context: WorkspaceGoalOperationsContext,
    mcp: { readonly _meta?: unknown } | undefined,
    request: Request | undefined
): unknown {
    const requestScopedMetadata = (): unknown => (request && context.metadataForRequest ? context.metadataForRequest(request) : undefined);
    const transportMetadata = mcp?._meta;
    return transportMetadata === undefined ? requestScopedMetadata() : transportMetadata;
}

function assertWorkspaceStable(context: WorkspaceGoalOperationsContext, key: string): void {
    if (context.isWorkspaceChanging?.(key, context.role)) {
        throw new Error("A workspace change is in progress; retry after it settles.");
    }
}

function requireConversationKey(context: WorkspaceGoalOperationsContext, metadata: unknown): string {
    const key = context.conversationKey(metadata);
    if (!key) throw new Error("A trusted platform conversation identity is required.");
    return key;
}

interface GoalAssignment {
    readonly workspace?: string | undefined;
    readonly allowSingleEligible?: boolean;
    readonly beforeAssignment?: (conversationKey: string) => void;
}

function resolveAssignedScope(control: WorkspaceControl, role: string, conversationKey: string, assignment: GoalAssignment): ChatgptGoalScope {
    let binding = control.get(conversationKey, role);
    if (!binding) assignment.beforeAssignment?.(conversationKey);
    if (assignment.workspace) binding = control.select(conversationKey, role, assignment.workspace, false);
    if (!binding && assignment.allowSingleEligible) {
        const eligible = control.list();
        if (eligible.length === 1) binding = control.select(conversationKey, role, eligible[0]!.workspace, false);
        else if (eligible.length > 1) {
            const names = eligible
                .slice(0, 8)
                .map((entry) => entry.name)
                .join(", ");
            throw new Error("Multiple eligible workspaces exist (" + names + "); select one before registering a goal.");
        }
    }
    if (!binding) throw new Error("An assigned workspace is required to access goals.");
    return {
        conversationKey,
        role,
        workspace: binding.workspace,
        session: binding.session
    };
}

function assertContinuationLookup(goal: ChatgptGoal | null | undefined, revision: number | undefined, dispatchId: string): void {
    const attempt = goal?.inFlightDispatch ?? goal?.recentDispatches.at(-1);
    if (
        goal?.status !== "open" ||
        computeGoalRemainingBudget(goal).wallTimeMinutesRemaining <= 0 ||
        attempt?.dispatchId !== dispatchId ||
        attempt.revision !== revision ||
        (attempt.status !== "claimed" && attempt.status !== "acknowledged") ||
        (attempt.mode === "automatic" && attempt.status !== "acknowledged")
    ) {
        throw new Error("This continuation no longer matches the current goal checkpoint.");
    }
}

function continuationActivityBlocker(activity: WorkspaceScopeActivity | undefined): string | null {
    if (!activity) return "Workspace activity could not be verified.";
    if (activity.requiresHumanInput) return activity.summary || "Human input or approval is required before continuing.";
    if (activity.providerWaitRole) return activity.summary || "The required delegated provider is unavailable.";
    return activity.busy ? activity.summary || "Workspace work is still in progress." : null;
}

function isContinuationActivityInspectable(
    mode: "user_confirmed" | "automatic",
    hasContinuationWidget: boolean,
    goal: ChatgptGoal | null,
    revision: number,
    expectedRevision: number
): boolean {
    return (
        mode === "user_confirmed" &&
        hasContinuationWidget &&
        revision === expectedRevision &&
        goal?.status === "open" &&
        goal.inFlightDispatch?.status !== "ambiguous"
    );
}

function findUnclaimableDispatchId(
    mode: "user_confirmed" | "automatic",
    hasContinuationWidget: boolean,
    attempt: ChatgptGoalDispatchAttempt | null | undefined,
    scope: ChatgptGoalScope,
    permits: ChatgptGoalStore["continuationPermits"]
): string | null {
    if (
        mode !== "user_confirmed" ||
        !hasContinuationWidget ||
        attempt?.status !== "pending" ||
        permits.hasUnclaimed(scope, attempt.dispatchId, attempt.revision)
    )
        return null;
    return attempt.dispatchId;
}

export function settleEnrolledGoalRegistration(
    control: WorkspaceControl,
    enrollment: BrowserTabEnrollment,
    isWorkspaceChanging?: (key: string, role: string) => boolean
): { readonly state: "activated" | "failed"; readonly message: string } | null {
    const store = control.browserTabs;
    if (!store) return null;
    const current = store.list().find((entry) => entry.id === enrollment.id);
    const activation = current?.activation;
    if (!activation || current.status !== "verified") return null;
    if (activation.state === "activated" || activation.state === "failed") {
        return {
            state: activation.state,
            message: activation.outcome ?? activation.state
        };
    }
    const { conversationKey, role, registeredGoalId, registeredWorkspace } = activation;
    if (isWorkspaceChanging?.(conversationKey, role)) return null;
    const binding = control.get(conversationKey, role);
    const currentGoal =
        registeredGoalId && registeredWorkspace && binding && path.resolve(binding.workspace) === path.resolve(registeredWorkspace)
            ? control.goals.get({ conversationKey, role, ...binding }).goal
            : null;
    const settled =
        currentGoal?.id === registeredGoalId
            ? {
                  state: "activated" as const,
                  message: "The verified browser tab is associated with the already registered goal; automatic continuation starts after this turn."
              }
            : {
                  state: "failed" as const,
                  message: "The registered goal or its workspace changed before browser verification completed."
              };
    store.settleActivation(enrollment.id, {
        state: settled.state,
        reason: settled.message
    });
    return settled;
}

function authorizeGoalClearEnrollment(
    store: BrowserEnrollmentStore | undefined,
    conversationKey: string,
    role: string,
    identity: string | null,
    enrollmentId: string | undefined
): {
    readonly activation: NonNullable<BrowserTabEnrollment["activation"]> | null;
    readonly identity: string | null;
} {
    if (enrollmentId) {
        if (!identity || !store) throw new Error("Authenticated pending enrollment is required.");
        const pending = store.pendingActivationFor(conversationKey, role);
        const activation = pending?.activation;
        if (!activation || pending?.id !== enrollmentId || activation.conversationIdentity !== identity) {
            throw new Error("The exact pending enrollment is not available to this conversation.");
        }
        return { activation, identity };
    }
    const pending = store?.pendingActivationFor(conversationKey, role)?.activation;
    if (pending && pending.state !== "failed" && pending.state !== "activated") {
        throw new Error("Pass the exact pending enrollmentId from get_goal before clearing a pending request.");
    }
    return { activation: null, identity: null };
}

function enrollmentStatus(held: HeldGoalEnrollmentResult) {
    const activation = held.enrollment.activation;
    if (!activation) throw new Error("The browser enrollment did not hold this /goal request.");
    return {
        enrollmentId: held.enrollment.id,
        state: activation.state,
        expiresAt: activation.expiresAt,
        nextStep:
            "The goal is registered and its first turn may proceed. Wait for authenticated browser identity before sending automatic continuations."
    };
}

function pendingGoalEnrollment(context: WorkspaceGoalOperationsContext, conversationKey: string) {
    const held = context.control.browserTabs?.pendingActivationFor(conversationKey, context.role);
    const pending = held?.activation;
    return pending && held
        ? {
              state: pending.state,
              enrollmentId: held.id,
              expectedRevision: pending.input.expectedRevision,
              message:
                  pending.outcome ??
                  held.identityWaitDetail ??
                  "The goal is registered and work may proceed; automatic browser continuation is waiting for authenticated identity or confirmation."
          }
        : undefined;
}

async function observeRecoveryChallenge(context: WorkspaceGoalOperationsContext, conversationKey: string): Promise<ChatgptTurnState | null> {
    const candidate = context.control.browserTabs
        ?.list()
        .find(
            (entry) =>
                entry.status === "challenging" && entry.conversationKey === conversationKey && entry.role === context.role && entry.recoveryTurn
        );
    if (!candidate || candidate.status !== "challenging" || !context.browserDriver) return null;
    try {
        const observation = await context.browserDriver.observe(candidate);
        return isChatgptTabGone(observation) || isChatgptTabUnavailable(observation) ? null : observation;
    } catch {
        return null;
    }
}

async function confirmConversationChallenge(
    context: WorkspaceGoalOperationsContext,
    conversationKey: string,
    challenge: string,
    metadata: unknown
): Promise<{
    readonly isIdentityVerified: true;
    readonly goalEnrollment: ReturnType<typeof pendingGoalEnrollment>;
}> {
    const conversationIdentity = context.conversationIdentity?.(metadata);
    const recoveryObservation = conversationIdentity ? await observeRecoveryChallenge(context, conversationKey) : undefined;
    const binding = recoveryObservation ? context.control.get(conversationKey, context.role) : null;
    const recoveryGoal = binding
        ? context.control.goals.get({
              conversationKey,
              role: context.role,
              workspace: binding.workspace,
              session: binding.session
          }).goal
        : null;
    const confirmedTab =
        conversationIdentity &&
        context.control.browserTabs?.confirm(challenge, {
            conversationKey,
            role: context.role,
            conversationIdentity,
            ...(recoveryObservation && { recoveryObservation }),
            ...(recoveryGoal?.status === "open" && {
                recoveryGoalId: recoveryGoal.id
            })
        });
    if (confirmedTab) {
        const settled = confirmedTab.activation ? settleEnrolledGoalRegistration(context.control, confirmedTab, context.isWorkspaceChanging) : null;
        const goalEnrollment = confirmedTab.activation
            ? {
                  state: settled?.state ?? ("challenge_submitted" as const),
                  enrollmentId: confirmedTab.id,
                  expectedRevision: confirmedTab.activation.input.expectedRevision,
                  message: settled?.message ?? "Verified; the registered goal's browser association will settle after the workspace change."
              }
            : undefined;
        return { isIdentityVerified: true, goalEnrollment };
    }
    if (
        !context.control.conversationAliases?.confirmVerification(challenge, {
            conversationKey,
            role: context.role
        })
    ) {
        throw new Error("The verification or enrollment challenge is unknown, expired, or already used.");
    }
    return { isIdentityVerified: true, goalEnrollment: undefined };
}

function acknowledgeEnrolledDispatch(context: WorkspaceGoalOperationsContext, scope: ChatgptGoalScope, dispatchId: string): void {
    if (context.control.browserTabs) {
        didAcknowledgeBrowserContinuation(context.control.browserTabs, context.control.goals, scope, dispatchId);
    }
}

async function inspectCurrentScopeActivity(
    context: WorkspaceGoalOperationsContext,
    scope: ChatgptGoalScope,
    metadata: unknown,
    inspection?: { readonly readOnly: true }
): Promise<WorkspaceScopeActivity | undefined> {
    const activity = await context.inspectScopeActivity?.(scope, metadata, inspection);
    const binding = context.control.get(scope.conversationKey, scope.role);
    if (
        context.isWorkspaceChanging?.(scope.conversationKey, scope.role) ||
        binding?.workspace !== scope.workspace ||
        binding.session !== scope.session
    ) {
        throw new Error("The workspace binding changed during continuation or verification.");
    }
    return activity;
}

async function requestEnrollment(
    context: WorkspaceGoalOperationsContext,
    conversationKey: string,
    input: ChatgptGoalSetInput,
    metadata: unknown,
    registeredGoalId: string,
    registeredWorkspace: string,
    result: Record<string, unknown>
): Promise<Record<string, unknown>> {
    const conversationIdentity = context.conversationIdentity?.(metadata);
    const store = context.control.browserTabs;
    if (!store || !conversationIdentity || !context.requestGoalEnrollment) {
        return {
            ...result,
            enrollmentError: "The goal is registered and work may proceed, but automatic browser continuation is unavailable on this surface."
        };
    }
    try {
        const held = await context.requestGoalEnrollment({
            conversationKey,
            role: context.role,
            conversationIdentity,
            input,
            registeredGoalId,
            registeredWorkspace
        });
        return { ...result, enrollment: enrollmentStatus(held) };
    } catch (error) {
        return {
            ...result,
            enrollmentError:
                "The goal is registered and work may proceed, but automatic browser enrollment could not be prepared: " +
                (error instanceof Error ? error.message : "unknown error").slice(0, 500)
        };
    }
}

async function inspectGoalCompletion(
    context: WorkspaceGoalOperationsContext,
    scope: ChatgptGoalScope,
    goal: ChatgptGoal | null,
    metadata: unknown,
    signal: AbortSignal
): Promise<ChatgptGoalUpdateOptions> {
    const activity = await inspectCurrentScopeActivity(context, scope, metadata);
    if (activity?.busy !== false)
        return {
            hasActiveWork: true,
            ...(activity?.summary && { activeWorkSummary: activity.summary })
        };
    const observe = context.observeWorkspaceRevision;
    if (!observe) return { hasActiveWork: false };
    const workspaceRevisionSnapshot = goal ? goalRevisionObservationSnapshot(goal) : undefined;
    const freshPasses = goal ? goalChecksRequiringRevision(goal) : [];
    if (freshPasses.length === 0)
        return {
            hasActiveWork: false,
            workspaceRevisions: {},
            ...(workspaceRevisionSnapshot && { workspaceRevisionSnapshot })
        };

    const exclusionSets = new Map<string, readonly ExcludedInput[]>(
        freshPasses.map((check) => [workspaceExclusionKey(check.workspaceExclusions), check.workspaceExclusions ?? []])
    );
    const workspaceRevisions: Record<string, string | null> = {};
    let workspaceRevisionFailure: CommandInputObservationFailure | undefined;
    const didExhaustObservationCapacity = async (exclusions: Iterator<[string, readonly ExcludedInput[]]>): Promise<boolean> => {
        const next = exclusions.next();
        if (next.done) return false;
        const [key, excludedInputs] = next.value;
        const observation = await observe(scope.workspace, signal, excludedInputs);
        if (signal.aborted) throw new Error("Goal verification was cancelled.");
        if (observation.failure === "observation_capacity") return true;
        workspaceRevisions[key] = observation.revision;
        workspaceRevisionFailure ??= observation.failure;
        return didExhaustObservationCapacity(exclusions);
    };
    if (await didExhaustObservationCapacity(exclusionSets[Symbol.iterator]())) {
        return {
            hasActiveWork: true,
            workspaceRevisions,
            ...(workspaceRevisionSnapshot && { workspaceRevisionSnapshot }),
            workspaceRevisionFailure: "observation_capacity"
        };
    }
    const currentActivity = await inspectCurrentScopeActivity(context, scope, metadata);
    if (currentActivity?.busy !== false) {
        return {
            hasActiveWork: true,
            ...(currentActivity?.summary && {
                activeWorkSummary: currentActivity.summary
            })
        };
    }
    return {
        hasActiveWork: false,
        workspaceRevisions,
        ...(workspaceRevisionSnapshot && { workspaceRevisionSnapshot }),
        ...(workspaceRevisionFailure && { workspaceRevisionFailure })
    };
}

async function callHandler<T>(
    error: (options: { readonly code: string; readonly message: string }) => never,
    operation: () => T | Promise<T>,
    signal?: AbortSignal
): Promise<T> {
    try {
        return await operation();
    } catch (error_: unknown) {
        if (signal?.aborted) throw error_;
        return error({
            code: "autodev_goal_operation_failed",
            message: error_ instanceof Error ? error_.message : "The workspace goal operation failed."
        });
    }
}

/**
Build canonical conversation-scoped goal commands. Callers mount this child
CLI only with a trusted WorkspaceGoalOperationsContext. The workspace MCP
gateway serves the Incur definitions to clients through Cli.fetch().
*/
export function createWorkspaceGoalOperations(context?: WorkspaceGoalOperationsContext): Cli.Cli {
    const isContinuationWidget = context?.continuationWidget === true;
    let cli: Cli.Cli = Cli.create(WORKSPACE_GOAL_SERVER, {
        description: "Read and update the authenticated conversation's workspace goal.",
        mcp: { tools: { discovery: "direct" } }
    }).app("goal-ui", {
        uri: GOAL_UI_URI,
        title: "AutoDev goal continuation and browser enrollment",
        description: "User-confirmed goal continuation and app-only browser enrollment proof.",
        html: GOAL_UI_HTML,
        csp: { connectDomains: [], resourceDomains: [] }
    });

    cli = cli.command("get-goal", {
        description:
            "Read the goal bound to this authenticated conversation and workspace. Pass dispatchId only for an [AutoDev goal continuation] request, or enrollmentChallenge only for an [AutoDev browser enrollment] or [AutoDev session verification] challenge.",
        options: registerAutoDevelopmentOperationPolicy(chatgptGoalLookupInputSchema, { readOnly: true }),
        output: chatgptGoalLookupOutputSchema,
        mcp: { name: GET_GOAL_TOOL, annotations: READ_ONLY_MCP_ANNOTATIONS },
        run: ({ options, error, mcp, request }) =>
            callHandler(
                error,
                async () => {
                    const active = requireContext(context);
                    const metadata = requestMetadata(active, mcp, request);
                    const conversationKey = requireConversationKey(active, metadata);
                    assertWorkspaceStable(active, conversationKey);
                    const { dispatchId, enrollmentChallenge } = options;
                    if ([dispatchId, enrollmentChallenge].filter((value) => value !== undefined).length > 1) {
                        throw new Error("Pass at most one of dispatchId or enrollmentChallenge.");
                    }
                    const { isIdentityVerified, goalEnrollment } =
                        enrollmentChallenge === undefined
                            ? {
                                  isIdentityVerified: false,
                                  goalEnrollment: pendingGoalEnrollment(active, conversationKey)
                              }
                            : await confirmConversationChallenge(active, conversationKey, enrollmentChallenge, metadata);
                    const binding = active.control.get(conversationKey, active.role);
                    const transport = {
                        continuationTransport: active.control.browserTabs?.verifiedFor(conversationKey, active.role)
                            ? ("enrolled_browser_tab" as const)
                            : ("unqualified" as const),
                        userConfirmedContinuation: isContinuationWidget ? ("configured" as const) : ("unavailable" as const),
                        ...(isIdentityVerified && { identityVerified: true }),
                        ...(goalEnrollment && { goalEnrollment })
                    };
                    const scope = binding && {
                        conversationKey,
                        role: active.role,
                        workspace: binding.workspace,
                        session: binding.session
                    };
                    if (scope && dispatchId !== undefined) {
                        acknowledgeEnrolledDispatch(active, scope, dispatchId);
                        const activity = await inspectCurrentScopeActivity(active, scope, metadata, { readOnly: true });
                        const blocker = continuationActivityBlocker(activity);
                        if (blocker) throw new Error(blocker);
                    }
                    const current = scope && active.control.goals.get(scope);
                    const goal = current?.goal;
                    const remainingBudget = goal && computeGoalRemainingBudget(goal);
                    if (dispatchId !== undefined) assertContinuationLookup(goal || null, current ? current.revision : undefined, dispatchId);
                    if (!current)
                        return {
                            status: "unbound" as const,
                            goal: null,
                            ...transport
                        };
                    if (!goal) return { ...current, ...transport };

                    const {
                        workspaceProgressOperations: _operations,
                        delegatedProgressDeliverables: _deliverables,
                        validationProgressChecks: _checks,
                        ...visibleGoal
                    } = goal;
                    return {
                        ...current,
                        goal: visibleGoal,
                        evidence: summarizeGoalEvidence(goal),
                        remainingBudget,
                        ...transport
                    };
                },
                mcp?.signal ?? request?.signal
            )
    });

    cli = cli.command("set-goal", {
        description:
            "Register an explicitly submitted /goal objective before beginning work. A successful response means the goal is durable and first-turn work may begin immediately. Browser identity gates only automatic continuation. Include rawCommand, acceptance criteria and finite budgets.",
        options: registerAutoDevelopmentOperationPolicy(chatgptGoalStartToolInputSchema, { requiredRole: "operator" }),
        output: chatgptGoalStartOutputSchema,
        mcp: {
            name: SET_GOAL_TOOL,
            annotations: MUTATION_MCP_ANNOTATIONS,
            app: "goal-ui"
        },
        run: ({ options, error, mcp, request }) =>
            callHandler(
                error,
                async () => {
                    const active = requireContext(context);
                    const metadata = requestMetadata(active, mcp, request);
                    const conversationKey = requireConversationKey(active, metadata);
                    assertWorkspaceStable(active, conversationKey);
                    const { allowUserConfirmedFallback, ...input } = options;
                    active.control.browserTabs?.assertRequestNotFailed(conversationKey, active.role, input.idempotencyKey);
                    const scope = resolveAssignedScope(active.control, active.role, conversationKey, {
                        workspace: input.workspace,
                        allowSingleEligible: true,
                        beforeAssignment: (key) => active.control.goals.assertUnboundRegistration(key, input.expectedRevision)
                    });
                    const result = active.control.goals.set(scope, input);
                    if (
                        active.control.browserTabs?.verifiedFor(conversationKey, active.role) ||
                        (allowUserConfirmedFallback && isContinuationWidget)
                    ) {
                        return chatgptGoalStartOutputSchema.parse(result);
                    }
                    if (!result.goalId) {
                        return {
                            ...result,
                            enrollmentError: "The goal is registered but the goal store did not return its identity for browser association."
                        };
                    }
                    return chatgptGoalStartOutputSchema.parse(
                        await requestEnrollment(active, conversationKey, input, metadata, result.goalId, scope.workspace, result)
                    );
                },
                mcp?.signal ?? request?.signal
            )
    });

    cli = cli.command("update-goal", {
        description:
            "Update the current goal using its revision and idempotency key. Preserve user requirements, record evidence, verify settled work before resuming or completing, and include the exact /goal pause or /goal resume command where required.",
        options: registerAutoDevelopmentOperationPolicy(chatgptGoalUpdateToolInputSchema, { requiredRole: "operator" }),
        output: chatgptGoalMutationOutputSchema,
        mcp: { name: UPDATE_GOAL_TOOL, annotations: MUTATION_MCP_ANNOTATIONS },
        run: ({ options, error, mcp, request }) =>
            callHandler(
                error,
                async () => {
                    const active = requireContext(context);
                    const metadata = requestMetadata(active, mcp, request);
                    const conversationKey = requireConversationKey(active, metadata);
                    assertWorkspaceStable(active, conversationKey);
                    const { rawCommand, ...input } = options;
                    if (input.providerWaitRole && !declaredDelegatedRoleNames().includes(input.providerWaitRole)) {
                        throw new Error("Provider resource waits require a declared delegated role.");
                    }
                    const scope = resolveAssignedScope(active.control, active.role, conversationKey, {});
                    const current = active.control.goals.get(scope);
                    const currentStatus = current.goal?.status;
                    const isStopped = currentStatus === "paused" || currentStatus === "blocked";
                    const targetStatus = input.status ?? currentStatus;
                    const hasCurrentRevision = current.goal !== null && current.revision === input.expectedRevision;
                    const isResumeRequested = rawCommand !== undefined && input.status === "open";
                    const updateOptions =
                        hasCurrentRevision && targetStatus === "completion_requested" && canRequestGoalCompletion(current.goal)
                            ? await inspectGoalCompletion(
                                  active,
                                  scope,
                                  current.goal,
                                  metadata,
                                  mcp?.signal ?? request?.signal ?? new AbortController().signal
                              )
                            : { hasActiveWork: true };
                    const resumeActivity =
                        hasCurrentRevision && isStopped && isResumeRequested ? await inspectCurrentScopeActivity(active, scope, metadata) : undefined;
                    const resumeBlockedReason =
                        isResumeRequested && resumeActivity?.busy !== false
                            ? (resumeActivity?.summary ?? "The gateway could not verify that workspace work settled before resuming the goal.")
                            : undefined;
                    const updated = active.control.goals.update(scope, input, {
                        ...updateOptions,
                        requiresResumeCommand: rawCommand === undefined,
                        ...(resumeBlockedReason && { resumeBlockedReason })
                    });
                    active.control.goals.continuationPermits.invalidate(scope, {
                        revision: input.expectedRevision
                    });
                    return updated;
                },
                mcp?.signal ?? request?.signal
            )
    });

    cli = cli.command("clear-goal", {
        description:
            "Clear this conversation's goal at its current revision after workspace work settles. Use enrollmentId only to cancel the exact pending browser enrollment returned by get_goal.",
        options: registerAutoDevelopmentOperationPolicy(chatgptGoalClearToolInputSchema, { requiredRole: "operator" }),
        output: chatgptGoalMutationOutputSchema,
        mcp: { name: CLEAR_GOAL_TOOL, annotations: CLEAR_MCP_ANNOTATIONS },
        run: ({ options, error, mcp, request }) =>
            callHandler(
                error,
                async () => {
                    const active = requireContext(context);
                    const metadata = requestMetadata(active, mcp, request);
                    const conversationKey = requireConversationKey(active, metadata);
                    assertWorkspaceStable(active, conversationKey);
                    const { rawCommand: _command, enrollmentId, ...input } = options;
                    const store = active.control.browserTabs;
                    const identity = enrollmentId ? (active.conversationIdentity?.(metadata) ?? null) : null;
                    const { activation } = authorizeGoalClearEnrollment(store, conversationKey, active.role, identity, enrollmentId);
                    const scope = resolveAssignedScope(active.control, active.role, conversationKey, {});
                    const current = active.control.goals.get(scope);
                    if (
                        activation &&
                        current.goal &&
                        (activation.registeredGoalId !== current.goal.id || activation.registeredWorkspace !== scope.workspace)
                    ) {
                        return {
                            status: "already_clear" as const,
                            revision: current.revision,
                            goalId: current.goal.id
                        };
                    }
                    if (current.goal && current.revision === input.expectedRevision) {
                        const activity = await inspectCurrentScopeActivity(active, scope, metadata);
                        if (activity?.busy !== false) {
                            throw new Error(
                                activity?.summary ?? "The gateway could not verify that workspace work settled before clearing the goal."
                            );
                        }
                    }
                    const cleared = active.control.goals.clear(scope, input);
                    active.control.goals.continuationPermits.invalidate(scope, {
                        revision: input.expectedRevision
                    });
                    if (activation && store && identity && enrollmentId) {
                        try {
                            store.cancelPendingActivation(conversationKey, active.role, identity, enrollmentId, activation.input.expectedRevision);
                        } catch (error_) {
                            const verified = store.list().find((entry) => entry.id === enrollmentId && entry.status === "verified");
                            if (verified?.activation?.conversationIdentity !== identity) throw error_;
                            settleEnrolledGoalRegistration(active.control, verified);
                        }
                    }
                    return cleared;
                },
                mcp?.signal ?? request?.signal
            )
    });

    cli = cli.command(GOAL_CONTINUE_TOOL.replaceAll("_", "-"), {
        description: isContinuationWidget
            ? "Prepare one bounded single-flight continuation after checking budgets, workspace activity and reconciliation state. The user confirms it through the goal widget. An enrolled browser tab continues automatically after this turn and does not reserve a second dispatch."
            : "Report that user-confirmed continuation is unavailable on this surface. It issues no reservation.",
        options: registerAutoDevelopmentOperationPolicy(requestContinuationInputSchema, { requiredRole: "operator" }),
        output: requestContinuationOutputSchema,
        mcp: {
            name: GOAL_CONTINUE_TOOL,
            annotations: MUTATION_MCP_ANNOTATIONS,
            ...(isContinuationWidget && { app: "goal-ui" })
        },
        run: ({ options, error, mcp, request }) =>
            callHandler(
                error,
                async () => {
                    const active = requireContext(context);
                    const metadata = requestMetadata(active, mcp, request);
                    const conversationKey = requireConversationKey(active, metadata);
                    assertWorkspaceStable(active, conversationKey);
                    const scope = resolveAssignedScope(active.control, active.role, conversationKey, {});
                    const initial = active.control.goals.get(scope);
                    if (active.control.browserTabs?.verifiedFor(scope.conversationKey, scope.role)) {
                        return {
                            continuationReady: false,
                            continuationTransport: "qualified" as const,
                            expectedRevision: initial.revision,
                            continuationsRemaining: initial.goal ? computeGoalRemainingBudget(initial.goal).continuationsRemaining : 0,
                            stopped: false,
                            waitReason: "automatic_browser_continuation",
                            message:
                                "AutoDev continues this goal automatically through the enrolled browser tab once this turn finishes and work settles. End this turn; do not request a confirmation widget."
                        };
                    }
                    const { expectedRevision, mode, providerBlockedReason } = options;
                    const shouldInspect = isContinuationActivityInspectable(
                        mode,
                        isContinuationWidget,
                        initial.goal,
                        initial.revision,
                        expectedRevision
                    );
                    const activity = shouldInspect ? await inspectCurrentScopeActivity(active, scope, metadata) : undefined;
                    const current = shouldInspect ? active.control.goals.get(scope) : initial;
                    const permits = active.control.goals.continuationPermits;
                    const isPermitCapacityExhausted = mode === "user_confirmed" && isContinuationWidget && !permits.hasCapacity(scope);
                    const transport = isContinuationWidget && !isPermitCapacityExhausted ? "user_confirmed_only" : "unavailable";
                    const attempt = current.goal?.inFlightDispatch;
                    const unclaimableDispatchId = findUnclaimableDispatchId(mode, isContinuationWidget, attempt, scope, permits);
                    const outcome = active.control.goals.beginContinuationDispatch(scope, {
                        mode,
                        expectedRevision,
                        transportState: transport,
                        ...(isPermitCapacityExhausted && {
                            transportUnavailableReason: GOAL_CONTINUATION_PERMIT_LIMIT
                        }),
                        ...(unclaimableDispatchId && {
                            unclaimableDispatchId
                        }),
                        hasActiveWork: activity?.busy !== false || activity?.providerWaitRole !== undefined,
                        requiresHumanInput: activity?.requiresHumanInput ?? false,
                        ...(activity?.summary && {
                            activeWorkSummary: activity.summary
                        }),
                        ...(providerBlockedReason && {
                            providerBlockedReason
                        }),
                        ...(activity?.providerBlocker && {
                            observedProviderBlocker: activity.providerBlocker
                        })
                    });
                    if (!outcome.dispatched) {
                        if (outcome.stopped)
                            permits.invalidate(scope, {
                                revision: expectedRevision
                            });
                        return {
                            continuationReady: false,
                            continuationTransport: transport,
                            expectedRevision: outcome.revision,
                            continuationsRemaining: outcome.remainingBudget.continuationsRemaining,
                            stopped: outcome.stopped,
                            ...(outcome.waitReason && {
                                waitReason: outcome.waitReason
                            }),
                            ...(outcome.requiresReconciliation && {
                                requiresReconciliation: true
                            }),
                            ...(outcome.stopReason && {
                                stopCode: outcome.stopReason.code
                            }),
                            message: outcome.message
                        };
                    }
                    const permit = permits.issue(scope, outcome.dispatchId, outcome.revision, outcome.prompt);
                    return {
                        continuationReady: true,
                        continuationTransport: transport,
                        expectedRevision: outcome.revision,
                        continuationsRemaining: outcome.remainingBudget.continuationsRemaining,
                        dispatchId: outcome.dispatchId,
                        continuationPermit: permit,
                        goalTitle: current.goal?.title ?? "Active goal",
                        remainingWorkCount: current.goal?.remainingWork.length ?? 0
                    };
                },
                mcp?.signal ?? request?.signal
            )
    });

    return cli;
}
