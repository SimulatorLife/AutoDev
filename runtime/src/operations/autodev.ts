import { realpathSync } from "node:fs";

import {
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    CHANGE_ATTRIBUTION_PAGE_LIMIT,
    type ChatgptConversationLookup,
    controlApiWorkspacePatchResponseSchema,
    controlApiWorkspacesResponseSchema,
    delegatedTaskLookupSchema,
    EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
    exactGoalId,
    externalWorkspaceAdmissionInputSchema,
    externalWorkspaceAdmissionsStatusSchema,
    externalWorkspaceRevocationInputSchema,
    exactTaskId,
    parseChatgptConversationReference,
    recoveryDiagnosticsReportSchema,
    safeAutoDevelopmentSessionId,
    SESSION_EVENTS_PAGE_DEFAULT,
    SESSION_EVENTS_PAGE_LIMIT,
    SESSION_FLEET_SCAN_LIMIT,
    SESSION_HOOK_DENIAL_WINDOW_DAYS,
    SESSION_ITEMS_PAGE_DEFAULT,
    SESSION_ITEMS_PAGE_LIMIT,
    SESSION_RECENT_LIMIT,
    sessionChangeAttributionReportSchema,
    type SessionDiagnosticsReport,
    sessionDiagnosticsReportSchema,
    sessionFleetScanResponseSchema,
    sessionHookDenialsResponseSchema,
    sessionRecentListResponseSchema,
    workspaceCatalogUpdateInputSchema
} from "@simulatorlife/autodev-core";
import { WorkspaceCatalogConflictError, WorkspaceCatalogUnknownWorkspaceError, WorkspaceCatalogValidationError } from "@simulatorlife/autodev-data";
import { queryChangeAttribution } from "@simulatorlife/autodev-data/diagnostics";
import { Cli, z } from "incur";

import { compareSessionInvestigations } from "../mcp/autodev-investigation-compare.ts";
import { createOpenCliChatgptTabDriver, type ChatgptBrowserTabDriver } from "../mcp/chatgpt-browser-turns.ts";
import {
    createChatgptConversationAliasStore,
    diagnosticsVerificationPrompt,
    resolveChatgptConversationAlias,
    verifyChatgptConversation,
    verifiedAliasSchema
} from "../mcp/chatgpt-conversation-aliases.ts";
import { admitExternalWorkspace, revokeExternalWorkspace } from "../mcp/external-workspace-admission.ts";
import { auditMutation } from "../control-api/operation-audit.ts";
import { ExternalWorkspaceAdmissionError, readExternalWorkspaceState, toBindingView } from "../mcp/external-workspace-state.ts";
import { collectRecoveryDiagnostics } from "../router/recovery-diagnostics.ts";
import { routerRuntimeStatusSchema } from "../router/status.ts";
import { fetchRouterStatus } from "../router/status-client.ts";
import { errorMessage } from "../shared/error-message.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { nativeSessionIdentity } from "../shared/native-session-observation.ts";
import { providerRoutingUpdateSchema } from "../shared/provider-routing-contract.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import {
    applyWorkspaceCatalogUpdate,
    readWorkspaceCatalog,
    workspaceCatalogEntryAuditResource,
    workspaceCatalogUpdateResponse
} from "./workspace-catalog.ts";
import { requestXacpxOrchestration } from "../xacpx/orchestration-client.ts";
import {
    AutoDevelopmentDiagnosticsError,
    lookupAutoDevelopmentTaskEvidence,
    readAutoDevelopmentDiagnostics,
    resolveAutoDevelopmentCodexHome
} from "./autodev-diagnostics.ts";

const ROLE_ENV = "AUTODEV_AGENT_ROLE";
const WORKSPACE_ENV = "AUTODEV_MCP_WORKSPACE";
const INTERNAL_REPOSITORY_ENV = "AUTODEV_INTERNAL_REPO_ROOT";
const COORDINATOR_ENV = "AUTODEV_XACPX_COORDINATOR_SESSION";

export interface AutoDevelopmentMcpScope {
    readonly workspace: string;
    readonly coordinatorSession: string;
}

/**
The gateway supplies the role, active workspace and AutoDev checkout root.
This operation set has no authority when it is run outside that exact
repository scope.
*/
export function resolveAutoDevelopmentMcpScope(environment: NodeJS.ProcessEnv = process.env): AutoDevelopmentMcpScope {
    const role = environment[ROLE_ENV]?.trim().toLowerCase();
    if (role !== "orchestrator") throw new Error("The AutoDev MCP is available only to the orchestrator role.");
    const workspace = environment[WORKSPACE_ENV]?.trim();
    const repositoryRoot = environment[INTERNAL_REPOSITORY_ENV]?.trim();
    const coordinatorSession = environment[COORDINATOR_ENV]?.trim();
    if (!workspace || !repositoryRoot || !coordinatorSession) {
        throw new Error("The AutoDev MCP requires a gateway-admitted AutoDev repository coordinator scope.");
    }
    try {
        if (realpathSync(workspace) !== realpathSync(repositoryRoot)) {
            throw new Error("The AutoDev MCP is available only while the AutoDev repository is the active workspace.");
        }
    } catch (error) {
        if (error instanceof Error && error.message.startsWith("The AutoDev MCP")) throw error;
        throw new Error("The AutoDev MCP could not verify the active repository scope.", { cause: error });
    }
    return { workspace, coordinatorSession };
}

const operationBooleanOptionSchema = z
    .union([z.boolean(), z.stringbool({ truthy: ["true"], falsy: ["false"] })])
    .describe("A boolean option; HTTP query values use true or false.");

const sessionDiagnosticsOptionsSchema = z
    .object({
        sessionId: z
            .string()
            .trim()
            .refine((value) => safeAutoDevelopmentSessionId(value) !== null, "Enter a valid AutoDev session ID."),
        includeEfficiency: operationBooleanOptionSchema.default(true),
        includeFailures: operationBooleanOptionSchema.default(false),
        allFailures: operationBooleanOptionSchema.default(false),
        includeItems: operationBooleanOptionSchema.default(false),
        itemsLimit: z.coerce.number().int().min(1).max(SESSION_ITEMS_PAGE_LIMIT).default(SESSION_ITEMS_PAGE_DEFAULT),
        itemsOffset: z.coerce.number().int().min(0).max(100_000).default(0),
        includeEvents: operationBooleanOptionSchema.default(false),
        eventsLimit: z.coerce.number().int().min(1).max(SESSION_EVENTS_PAGE_LIMIT).default(SESSION_EVENTS_PAGE_DEFAULT),
        eventsOffset: z.coerce.number().int().min(0).max(100_000).default(0),
        changesLimit: z.coerce.number().int().min(1).max(CHANGE_ATTRIBUTION_PAGE_LIMIT).default(CHANGE_ATTRIBUTION_PAGE_DEFAULT),
        changesOffset: z.coerce.number().int().min(0).max(100_000).default(0),
        threadId: z
            .string()
            .trim()
            .refine((value) => safeAutoDevelopmentSessionId(value) !== null, "Enter a valid AutoDev thread ID.")
            .optional(),
        taskScope: z
            .string()
            .trim()
            .refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID.")
            .optional(),
        offline: operationBooleanOptionSchema.default(false)
    })
    .strict();

const recentSessionsOptionsSchema = z
    .object({ limit: z.coerce.number().int().min(1).max(SESSION_RECENT_LIMIT).default(SESSION_RECENT_LIMIT) })
    .strict();

const fleetSessionScanOptionsSchema = z.object({ limit: z.coerce.number().int().min(1).max(SESSION_FLEET_SCAN_LIMIT).default(10) }).strict();

const hookDenialsOptionsSchema = z.object({ sinceDays: z.coerce.number().int().min(1).max(SESSION_HOOK_DENIAL_WINDOW_DAYS).default(7) }).strict();

const chatgptConversationIdOptionSchema = z
    .string()
    .trim()
    .min(1)
    .refine(
        (value) => parseChatgptConversationReference(value)?.kind === "conversation",
        "Enter a ChatGPT conversation UUID or a supported chatgpt.com conversation URL."
    )
    .transform((value) => {
        const reference = parseChatgptConversationReference(value);
        return reference?.kind === "conversation" ? reference.uuid : value;
    });

const chatgptConversationLookupOptionsSchema = z.object({ conversationId: chatgptConversationIdOptionSchema }).strict();

const recoveryDiagnosticsOptionsSchema = z.object({ dirtyOnly: operationBooleanOptionSchema.default(false) }).strict();

const delegatedTaskLookupOptionsSchema = z
    .object({
        taskId: z
            .string()
            .trim()
            .refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID.")
    })
    .strict();

const MAX_MULTI_VALUE_FILTER = 32;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

function normalizeAttributionTimestamp(raw: string, boundary: "start" | "end"): string {
    const normalized = DATE_ONLY_PATTERN.test(raw) ? `${raw}${boundary === "end" ? "T23:59:59.999Z" : "T00:00:00.000Z"}` : raw;
    return new Date(Date.parse(normalized)).toISOString();
}

function attributionTimestampSchema(name: string, boundary: "start" | "end") {
    return z
        .string()
        .trim()
        .optional()
        .refine(
            (value) =>
                value === undefined ||
                value === "" ||
                Number.isFinite(
                    Date.parse(DATE_ONLY_PATTERN.test(value) ? `${value}${boundary === "end" ? "T23:59:59.999Z" : "T00:00:00.000Z"}` : value)
                ),
            `The ${name} parameter must be a valid ISO timestamp.`
        )
        .transform((value) => (value === undefined || value === "" ? undefined : normalizeAttributionTimestamp(value, boundary)));
}

function attributionFilterListSchema(maxLength: number) {
    return z
        .union([
            z
                .string()
                .max(maxLength * MAX_MULTI_VALUE_FILTER)
                .describe("Comma-separated list of values."),
            z.array(z.string()).max(MAX_MULTI_VALUE_FILTER)
        ])
        .optional()
        .transform((value) =>
            value === undefined
                ? undefined
                : [...new Set((Array.isArray(value) ? value : value.split(",")).map((item) => item.trim()).filter(Boolean))]
        )
        .pipe(z.array(z.string().min(1).max(maxLength)).max(MAX_MULTI_VALUE_FILTER).optional());
}

const changeAttributionOptionsSchema = z
    .object({
        sessionId: z
            .string()
            .trim()
            .refine((value) => safeAutoDevelopmentSessionId(value) !== null, "Enter a valid AutoDev session ID.")
            .optional(),
        taskId: z
            .string()
            .trim()
            .refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID.")
            .optional(),
        goalId: z
            .string()
            .trim()
            .refine((value) => exactGoalId(value) !== null, "Enter a valid AutoDev goal ID.")
            .optional(),
        workspace: attributionFilterListSchema(100),
        role: attributionFilterListSchema(64),
        provider: attributionFilterListSchema(64),
        model: attributionFilterListSchema(128),
        since: attributionTimestampSchema("since", "start"),
        until: attributionTimestampSchema("until", "end"),
        limit: z.coerce.number().int().min(1).max(CHANGE_ATTRIBUTION_PAGE_LIMIT).default(CHANGE_ATTRIBUTION_PAGE_DEFAULT),
        offset: z.coerce.number().int().min(0).max(100_000).default(0)
    })
    .strict()
    .refine(({ since, until }) => since === undefined || until === undefined || Date.parse(since) <= Date.parse(until), {
        message: "The since parameter must not be after until.",
        path: ["since"]
    });

const nativeChatgptSessionIdSchema = z.string().regex(/^native:chatgpt:[0-9a-f]{24}$/u);
const conversationSessionIdSchema = z.union([z.string().uuid(), nativeChatgptSessionIdSchema]);
const chatgptConversationAliasesOutputSchema = z.array(verifiedAliasSchema.extend({ sessionId: conversationSessionIdSchema.nullable() }).strict());
const beginChatgptConversationVerificationOptionsSchema = z
    .object({
        conversationId: chatgptConversationIdOptionSchema,
        submit: operationBooleanOptionSchema.default(false)
    })
    .strict();
const manualChatgptConversationVerificationSchema = z
    .object({
        mode: z.literal("manual"),
        verificationId: z.string().uuid(),
        browserConversationId: z.string().uuid(),
        challenge: z.string().min(16).max(128),
        expiresAt: z.iso.datetime(),
        prompt: z.string().min(1).max(1000)
    })
    .strict();
const explicitTabChatgptConversationVerificationSchema = z
    .object({
        mode: z.literal("explicit_tab"),
        verificationId: z.string().uuid(),
        browserConversationId: z.string().uuid(),
        expiresAt: z.iso.datetime(),
        submitted: z.boolean()
    })
    .strict();
const chatgptConversationVerificationOutputSchema = z.discriminatedUnion("mode", [
    manualChatgptConversationVerificationSchema,
    explicitTabChatgptConversationVerificationSchema
]);
const resolvedConversationLookupSchema = z
    .object({
        status: z.literal("resolved"),
        sessionId: conversationSessionIdSchema
    })
    .strict();
const unresolvedConversationLookupSchema = z.object({ status: z.literal("unresolved") }).strict();
const conflictingConversationLookupSchema = z.object({ status: z.literal("conflict") }).strict();
const chatgptConversationLookupOutputSchema = z.union([
    resolvedConversationLookupSchema,
    unresolvedConversationLookupSchema,
    conflictingConversationLookupSchema
]);

const READ_ONLY_MCP_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
};

const ROUTING_UPDATE_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
};

const EXTERNAL_WORKSPACE_MUTATION_MCP_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
};

export type AutoDevelopmentDiagnosticsQuery =
    | ({ readonly kind: "session" } & z.output<typeof sessionDiagnosticsOptionsSchema>)
    | ({ readonly kind: "recent" } & z.output<typeof recentSessionsOptionsSchema>)
    | ({ readonly kind: "scan" } & z.output<typeof fleetSessionScanOptionsSchema>)
    | ({ readonly kind: "hooks" } & z.output<typeof hookDenialsOptionsSchema>);

export interface AutoDevelopmentOperationsOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly request?: typeof requestXacpxOrchestration;
    readonly diagnostics?: (query: AutoDevelopmentDiagnosticsQuery, options?: { readonly environment?: NodeJS.ProcessEnv }) => Promise<unknown>;
    readonly operatorActor?: string | null;
    readonly chatgptBrowserTabDriver?: () => ChatgptBrowserTabDriver;
}

const nullableString = z.string().nullable();
const providerPrioritySchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal("auto"), z.literal("disabled")]).nullable();
const providerSelectionSchema = z
    .object({
        provider: z.string(),
        model: nullableString,
        reasoningEffort: nullableString
    })
    .nullable();
const rolePrioritySchema = z.object({ configured: providerPrioritySchema, effectiveGroup: z.number().nullable() }).strict();
const providerPrioritiesSchema = z.object({ orchestrator: rolePrioritySchema, subagent: rolePrioritySchema }).strict();
const assignedProviderModelSchema = z
    .object({
        model: nullableString,
        modelSource: z.string(),
        reasoningEffort: nullableString
    })
    .strict();
const effectiveProviderModelSchema = z
    .object({
        model: z.string(),
        reasoningEffort: nullableString,
        selected: z.boolean()
    })
    .nullable();
const providerEligibilitySchema = z.object({ status: z.string(), reason: z.string().nullable(), detail: z.string().nullable() }).strict();
const providerModelRecordSchema = z.record(z.string(), z.unknown());
const providerDiscoverySchema = z.object({ status: z.string(), models: z.array(providerModelRecordSchema) }).strict();
const providerLimitsSchema = z.record(z.string(), z.unknown()).nullable();
const providerCapacitySchema = z
    .object({
        maxConcurrentRequests: z.number().nullable(),
        limits: providerLimitsSchema
    })
    .strict();
const providerInventoryItemSchema = z
    .object({
        id: z.string(),
        enabled: z.boolean(),
        enabledForScope: z.boolean(),
        priorities: providerPrioritiesSchema,
        assigned: assignedProviderModelSchema,
        effective: effectiveProviderModelSchema,
        eligibility: providerEligibilitySchema,
        discovery: providerDiscoverySchema,
        capacity: providerCapacitySchema,
        modelApi: z.unknown().nullable()
    })
    .strict();
const providerInventorySchema = z
    .object({
        observedAt: z.string(),
        role: z.string(),
        scope: z.enum(["orchestrator", "subagent"]),
        roleEnabled: z.boolean(),
        selection: providerSelectionSchema,
        providers: z.array(providerInventoryItemSchema)
    })
    .strict();

const metricNames = ["toolCalls", "tokens", "filesRead", "repeatedReads", "searches", "repeatedSearches", "ccc", "cgc", "lsp"] as const;
const metricNameSchema = z.enum(metricNames);
const metricSummarySchema = z
    .object({
        observed: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
        unavailableThreads: z.number().int().nonnegative(),
        total: z.number().nullable(),
        mean: z.number().nullable()
    })
    .strict();
const investigationSummarySchema = z
    .object({
        threads: z.number().int().nonnegative(),
        observedThreads: z.number().int().nonnegative(),
        unavailableThreads: z.number().int().nonnegative(),
        metrics: z.record(metricNameSchema, metricSummarySchema)
    })
    .strict();
const investigationMetricDeltaSchema = z.object({ total: z.number().nullable(), mean: z.number().nullable() }).strict();
const investigationComparisonSchema = z
    .object({
        note: z.string(),
        before: investigationSummarySchema,
        after: investigationSummarySchema,
        deltas: z.record(metricNameSchema, investigationMetricDeltaSchema)
    })
    .strict();

type OperationErrorContext = {
    readonly error: (options: { readonly code: string; readonly message: string }) => never;
};

async function execute<T>(context: OperationErrorContext, operation: () => Promise<T> | T): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        return context.error({
            code:
                error instanceof AutoDevelopmentDiagnosticsError
                    ? error.code
                    : error instanceof ExternalWorkspaceAdmissionError
                      ? `autodev_external_workspace_${error.code}`
                      : "autodev_operation_failed",
            message: errorMessage(error)
        });
    }
}

function externalWorkspaceAdmissionsView(environment: NodeJS.ProcessEnv): z.output<typeof externalWorkspaceAdmissionsStatusSchema> {
    const codexHome = resolveAutoDevelopmentCodexHome(environment);
    try {
        const state = readExternalWorkspaceState(codexHome);
        return externalWorkspaceAdmissionsStatusSchema.parse({
            schema: EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
            revision: state.revision,
            bindings: state.bindings.map(toBindingView),
            pending: state.pending
        });
    } catch (error) {
        if (error instanceof ExternalWorkspaceAdmissionError) throw error;
        throw new AutoDevelopmentDiagnosticsError(
            "autodev_external_workspace_admissions_unavailable",
            "External workspace admission state is unavailable or invalid."
        );
    }
}

function requireExternalWorkspaceOperator(operatorActor: string | null | undefined): string {
    const actor = operatorActor?.trim();
    if (!actor) {
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "External workspace admission controls require an operator.");
    }
    return actor;
}

function requireChatgptConversationOperator(operatorActor: string | null | undefined): void {
    if (!operatorActor?.trim()) {
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "ChatGPT conversation identity operations require an operator.");
    }
}

export function createAutoDevelopmentCli({
    environment = process.env,
    request = requestXacpxOrchestration,
    diagnostics = readAutoDevelopmentDiagnostics,
    operatorActor = null,
    chatgptBrowserTabDriver
}: AutoDevelopmentOperationsOptions = {}) {
    const socketPath = resolveXacpxOrchestrationSocketPath(undefined, environment);
    let registration: Promise<void> | undefined;

    const registerCoordinator = async (scope: AutoDevelopmentMcpScope): Promise<void> => {
        await request(socketPath, "coordinator.register_external", {
            coordinatorSession: scope.coordinatorSession,
            workspace: scope.workspace
        });
    };

    const ensureCoordinator = async (scope: AutoDevelopmentMcpScope): Promise<void> => {
        registration ??= registerCoordinator(scope);
        const pending = registration;
        try {
            await pending;
        } catch (error) {
            if (registration === pending) registration = undefined;
            throw error;
        }
    };

    const callRouter = async (scope: AutoDevelopmentMcpScope, method: string, parameters: Record<string, unknown>): Promise<unknown> => {
        await ensureCoordinator(scope);
        return request(socketPath, method, parameters);
    };

    const readDiagnostics = async <T extends z.ZodType>(query: AutoDevelopmentDiagnosticsQuery, outputSchema: T): Promise<z.output<T>> => {
        resolveAutoDevelopmentMcpScope(environment);
        return outputSchema.parse(await diagnostics(query, { environment }));
    };

    const operations = Cli.create("operations", {
        description: "AutoDev first-party operations.",
        version: "1.0.0",
        mcp: { name: "autodev", stateless: true, tools: { discovery: "direct" } }
    })
        .command("get-router-status", {
            description: "Read current operational Router status without historical telemetry or routing event bodies.",
            options: z.object({}).strict(),
            output: routerRuntimeStatusSchema,
            mcp: { title: "Get AutoDev Router status", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return routerRuntimeStatusSchema.parse(await fetchRouterStatus(environment));
                })
        })
        .command("list-model-providers", {
            description: [
                "Read current AutoDev Router provider enablement, priorities, assigned and effective models and reasoning effort, discovered models,",
                "eligibility, capacity limits, and model-API host readiness for one role."
            ].join(" "),
            options: z.object({ role: z.string().trim().min(1).optional() }).strict(),
            output: providerInventorySchema,
            mcp: { title: "List AutoDev model providers", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return providerInventorySchema.parse(
                        await callRouter(scope, "provider.list", {
                            coordinatorSession: scope.coordinatorSession,
                            role: options.role ?? "default"
                        })
                    );
                })
        });

    const operationsProviders = operations
        .command("update-provider-routing", {
            description: [
                "Change canonical Router settings for one provider: global enablement, orchestrator or subagent priority, assigned model and reasoning effort,",
                "or a named subagent model. To direct a child task, update the routing policy first, then create and manage it with the XACPX tools."
            ].join(" "),
            options: providerRoutingUpdateSchema,
            output: providerInventorySchema,
            mcp: { title: "Update AutoDev provider routing", annotations: ROUTING_UPDATE_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return providerInventorySchema.parse(
                        await callRouter(scope, "provider.update", {
                            coordinatorSession: scope.coordinatorSession,
                            provider: options.provider.trim(),
                            ...(options.enabled !== undefined && { enabled: options.enabled }),
                            ...(options.scope && { scope: options.scope }),
                            ...(options.agentRole && { agentRole: options.agentRole.trim() }),
                            ...(options.priority !== undefined && { priority: options.priority }),
                            ...(options.model !== undefined && { model: options.model === null ? null : options.model.trim() }),
                            ...(options.reasoningEffort !== undefined && {
                                reasoningEffort: options.reasoningEffort === null ? null : options.reasoningEffort.trim()
                            })
                        })
                    );
                })
        })
        .command("get-session-diagnostics", {
            description: [
                "Read a bounded, redacted diagnostics report for one session or thread from the Runtime diagnostics engine.",
                "Prompt bodies and credentials are not returned."
            ].join(" "),
            options: sessionDiagnosticsOptionsSchema,
            output: sessionDiagnosticsReportSchema,
            mcp: { title: "Get AutoDev session diagnostics", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const { sessionId, ...queryOptions } = options;
                    return readDiagnostics({ kind: "session", sessionId, ...queryOptions }, sessionDiagnosticsReportSchema);
                })
        });

    const operationsSessions = operationsProviders
        .command("list-recent-sessions", {
            description: "List the newest bounded session summaries from the Runtime diagnostics engine.",
            options: recentSessionsOptionsSchema,
            output: sessionRecentListResponseSchema,
            mcp: { title: "List recent AutoDev sessions", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "recent", limit: options.limit }, sessionRecentListResponseSchema))
        })
        .command("get-recent-session-scan", {
            description: "Read the bounded fleet diagnostics scan from the Runtime diagnostics engine.",
            options: fleetSessionScanOptionsSchema,
            output: sessionFleetScanResponseSchema,
            mcp: { title: "Scan recent AutoDev sessions", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "scan", limit: options.limit }, sessionFleetScanResponseSchema))
        });

    const operationsRecovery = operationsSessions
        .command("list-hook-denials", {
            description: "Read the Runtime's PreToolUse denial summary for a bounded number of days.",
            options: hookDenialsOptionsSchema,
            output: sessionHookDenialsResponseSchema,
            mcp: { title: "List recent AutoDev hook denials", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "hooks", sinceDays: options.sinceDays }, sessionHookDenialsResponseSchema))
        })
        .command("get-recovery-diagnostics", {
            description: "Read retained XACPX coordinator, command lease, and specialized turn recovery evidence.",
            options: recoveryDiagnosticsOptionsSchema,
            output: recoveryDiagnosticsReportSchema,
            mcp: { title: "Read XACPX recovery diagnostics", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return recoveryDiagnosticsReportSchema.parse(
                        collectRecoveryDiagnostics(resolveAutoDevelopmentCodexHome(environment), options.dirtyOnly)
                    );
                })
        });

    const operationsTaskEvidence = operationsRecovery
        .command("get-delegated-task-lookup", {
            description: "Read the retained, bounded lifecycle evidence for one delegated task.",
            options: delegatedTaskLookupOptionsSchema,
            output: delegatedTaskLookupSchema,
            mcp: { title: "Look up delegated task evidence", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    const lookup = lookupAutoDevelopmentTaskEvidence(options.taskId, resolveAutoDevelopmentCodexHome(environment));
                    try {
                        return delegatedTaskLookupSchema.parse(lookup);
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_task_lookup_unavailable",
                            "Retained coordinator task evidence could not be fully read."
                        );
                    }
                })
        })
        .command("get-change-attribution", {
            description: "Read scoped, privacy-filtered file and commit change attribution evidence.",
            options: changeAttributionOptionsSchema,
            output: sessionChangeAttributionReportSchema,
            mcp: { title: "Read change attribution", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    const root = resolveAutoDevelopmentCodexHome(environment);
                    let taskWindow:
                        | {
                              readonly taskId: string;
                              readonly workerSession: string;
                              readonly startedAt: string | null;
                              readonly endedAt: string | null;
                          }
                        | undefined;
                    if (options.taskId !== undefined) {
                        const lookup = lookupAutoDevelopmentTaskEvidence(options.taskId, root);
                        if (lookup.status === "unresolved") {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_control_api_unknown_task",
                                "No retained delegated task matches this ID."
                            );
                        }
                        if (lookup.status === "conflict") {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_control_api_conflicting_task",
                                "Multiple retained tasks match this ID."
                            );
                        }
                        taskWindow = {
                            taskId: lookup.task.taskId,
                            workerSession: lookup.task.workerSession,
                            startedAt: lookup.task.admittedAt ?? lookup.task.createdAt,
                            endedAt: lookup.task.endedAt
                        };
                    }
                    return sessionChangeAttributionReportSchema.parse(
                        queryChangeAttribution({
                            codexHome: root,
                            ...(options.sessionId !== undefined && { sessionId: options.sessionId }),
                            ...(taskWindow !== undefined && { taskWindow }),
                            ...(options.goalId !== undefined && { goalId: options.goalId }),
                            ...(options.workspace !== undefined && { workspace: options.workspace }),
                            ...(options.role !== undefined && { role: options.role }),
                            ...(options.provider !== undefined && { provider: options.provider }),
                            ...(options.model !== undefined && { model: options.model }),
                            ...(options.since !== undefined && { since: options.since }),
                            ...(options.until !== undefined && { until: options.until }),
                            limit: options.limit,
                            offset: options.offset
                        })
                    );
                })
        });

    return operationsTaskEvidence
        .command("list-workspace-catalog", {
            description: "Read the canonical workspace catalog with configuration health, runtime observations and reconciliation history.",
            options: z.object({}).strict(),
            output: controlApiWorkspacesResponseSchema,
            mcp: { title: "List configured workspaces", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readWorkspaceCatalog(scope.workspace);
                })
        })
        .command("update-workspace-catalog-entry", {
            description: "Update one workspace's canonical configuration using the revision returned by the workspace catalog. Requires an operator.",
            options: workspaceCatalogUpdateInputSchema,
            output: controlApiWorkspacePatchResponseSchema,
            mcp: operatorActor ? { title: "Update a workspace configuration", annotations: EXTERNAL_WORKSPACE_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = operatorActor?.trim();
                    if (!actor) {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "Workspace catalog updates require an operator.");
                    }
                    let written: ReturnType<typeof applyWorkspaceCatalogUpdate>;
                    try {
                        written = applyWorkspaceCatalogUpdate(scope.workspace, options);
                    } catch (writeError) {
                        if (writeError instanceof WorkspaceCatalogConflictError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_revision_conflict", writeError.message);
                        }
                        if (writeError instanceof WorkspaceCatalogUnknownWorkspaceError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_unknown", writeError.message);
                        }
                        if (writeError instanceof WorkspaceCatalogValidationError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_invalid_update", writeError.message);
                        }
                        throw writeError;
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "update_workspace_catalog_entry",
                        resource: workspaceCatalogEntryAuditResource(options.workspaceId),
                        outcome: "ok",
                        changes: { id: options.workspaceId, revision: written.revision }
                    });
                    return workspaceCatalogUpdateResponse(scope.workspace, written);
                })
        })
        .command("list-chatgpt-conversation-aliases", {
            description: "List verified ChatGPT conversation identities retained for diagnostics lookup.",
            options: z.object({}).strict(),
            output: chatgptConversationAliasesOutputSchema,
            mcp: operatorActor ? { title: "List verified ChatGPT conversation identities", annotations: READ_ONLY_MCP_ANNOTATIONS } : false,
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireChatgptConversationOperator(operatorActor);
                    try {
                        const gatewayDirectory = mcpGatewayDirectory(resolveAutoDevelopmentCodexHome(environment));
                        return chatgptConversationAliasesOutputSchema.parse(
                            createChatgptConversationAliasStore(gatewayDirectory)
                                .list()
                                .map((alias) => ({
                                    ...alias,
                                    sessionId: nativeSessionIdentity({ client: "chatgpt", sessionId: alias.conversationKey })
                                }))
                        );
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_chatgpt_aliases_unavailable",
                            "Verified ChatGPT conversation identities are unreadable or invalid."
                        );
                    }
                })
        })
        .command("begin-chatgpt-conversation-verification", {
            description: [
                "Create a single-use, expiring challenge that verifies read-only diagnostics identity for one ChatGPT conversation.",
                "Set submit to true only to send the challenge in the explicitly selected idle browser tab; it does not enroll the tab for /goal continuation."
            ].join(" "),
            options: beginChatgptConversationVerificationOptionsSchema,
            output: chatgptConversationVerificationOutputSchema,
            mcp: operatorActor
                ? { title: "Begin ChatGPT conversation verification", annotations: EXTERNAL_WORKSPACE_MUTATION_MCP_ANNOTATIONS }
                : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireChatgptConversationOperator(operatorActor);
                    const gatewayDirectory = mcpGatewayDirectory(resolveAutoDevelopmentCodexHome(environment));
                    const aliases = createChatgptConversationAliasStore(gatewayDirectory);
                    if (!options.submit) {
                        try {
                            const verification = aliases.beginVerification(options.conversationId);
                            return manualChatgptConversationVerificationSchema.parse({
                                mode: "manual",
                                ...verification,
                                prompt: diagnosticsVerificationPrompt(verification.challenge)
                            });
                        } catch {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_chatgpt_verification_unavailable",
                                "ChatGPT conversation identity verification is unavailable."
                            );
                        }
                    }
                    try {
                        const verification = await verifyChatgptConversation({
                            aliases,
                            driver: chatgptBrowserTabDriver?.() ?? createOpenCliChatgptTabDriver(),
                            expectedUuid: options.conversationId
                        });
                        return explicitTabChatgptConversationVerificationSchema.parse({
                            mode: "explicit_tab",
                            ...verification
                        });
                    } catch (verificationError) {
                        throw new AutoDevelopmentDiagnosticsError("autodev_chatgpt_verification_failed", errorMessage(verificationError));
                    }
                })
        })
        .command("get-chatgpt-conversation-lookup", {
            description: "Resolve a ChatGPT conversation UUID or supported URL using retained, challenge-verified identity evidence.",
            options: chatgptConversationLookupOptionsSchema,
            output: chatgptConversationLookupOutputSchema,
            mcp: { title: "Look up a verified ChatGPT conversation", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    let result: ChatgptConversationLookup;
                    try {
                        result = resolveChatgptConversationAlias(resolveAutoDevelopmentCodexHome(environment), options.conversationId);
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_chatgpt_lookup_store_unavailable",
                            "Verified ChatGPT enrollment history is unreadable or invalid."
                        );
                    }
                    return chatgptConversationLookupOutputSchema.parse(result);
                })
        })
        .command("get-session-investigation-comparison", {
            description: [
                "Compare observed tool-call, token, file-read, search, and code-context metrics for two sessions.",
                "Missing observations remain missing; the comparison is descriptive and does not establish causation."
            ].join(" "),
            options: z
                .object({
                    beforeSessionId: z.string().trim().min(1),
                    afterSessionId: z.string().trim().min(1)
                })
                .strict(),
            output: investigationComparisonSchema,
            mcp: { title: "Compare session investigation metrics", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const beforeOptions = sessionDiagnosticsOptionsSchema.parse({
                        sessionId: options.beforeSessionId,
                        includeEfficiency: true
                    });
                    const afterOptions = sessionDiagnosticsOptionsSchema.parse({
                        sessionId: options.afterSessionId,
                        includeEfficiency: true
                    });
                    const [before, after] = await Promise.all([
                        readDiagnostics({ kind: "session", ...beforeOptions }, sessionDiagnosticsReportSchema),
                        readDiagnostics({ kind: "session", ...afterOptions }, sessionDiagnosticsReportSchema)
                    ]);
                    const beforeReport = sessionDiagnosticsReportSchema.safeParse(before);
                    const afterReport = sessionDiagnosticsReportSchema.safeParse(after);
                    if (!beforeReport.success || !afterReport.success) {
                        throw new Error("The AutoDev diagnostics API returned an invalid session report.");
                    }
                    return compareSessionInvestigations(beforeReport.data as SessionDiagnosticsReport, afterReport.data as SessionDiagnosticsReport);
                })
        })
        .command("list-external-workspace-admissions", {
            description: "Read the current external conversation workspace bindings and pending admission requests.",
            options: z.object({}).strict(),
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: { title: "List external workspace admissions", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ error }) => execute({ error }, () => externalWorkspaceAdmissionsView(environment))
        })
        .command("admit-external-workspace", {
            description:
                "Admit a verified external conversation digest to an authorized workspace. Requires an operator and the current admission revision.",
            options: externalWorkspaceAdmissionInputSchema,
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: operatorActor ? { title: "Admit an external workspace", annotations: EXTERNAL_WORKSPACE_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const admittedBy = requireExternalWorkspaceOperator(operatorActor);
                    const codexHome = resolveAutoDevelopmentCodexHome(environment);
                    admitExternalWorkspace({
                        codexHome,
                        conversationKey: options.conversationKey,
                        role: options.role,
                        workspace: options.workspace,
                        admittedBy,
                        expectedRevision: options.expectedRevision,
                        ...(options.rebind !== undefined && { rebind: options.rebind })
                    });
                    return externalWorkspaceAdmissionsView(environment);
                })
        })
        .command("revoke-external-workspace", {
            description: "Revoke an external conversation workspace binding. Requires an operator and the current admission revision.",
            options: externalWorkspaceRevocationInputSchema,
            output: externalWorkspaceAdmissionsStatusSchema,
            mcp: operatorActor ? { title: "Revoke an external workspace", annotations: EXTERNAL_WORKSPACE_MUTATION_MCP_ANNOTATIONS } : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    requireExternalWorkspaceOperator(operatorActor);
                    const codexHome = resolveAutoDevelopmentCodexHome(environment);
                    revokeExternalWorkspace({
                        codexHome,
                        conversationKey: options.conversationKey,
                        role: options.role,
                        expectedRevision: options.expectedRevision
                    });
                    return externalWorkspaceAdmissionsView(environment);
                })
        });
}
