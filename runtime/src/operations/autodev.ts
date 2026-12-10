import { realpathSync } from "node:fs";

import { Cli, z } from "incur";
import {
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    CHANGE_ATTRIBUTION_PAGE_LIMIT,
    type ChatgptConversationLookup,
    delegatedTaskLookupSchema,
    exactGoalId,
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
    type SessionDiagnosticsReport,
    sessionChangeAttributionReportSchema,
    sessionDiagnosticsReportSchema,
    sessionFleetScanResponseSchema,
    sessionHookDenialsResponseSchema,
    sessionRecentListResponseSchema
} from "@simulatorlife/autodev-core";
import { queryChangeAttribution } from "@simulatorlife/autodev-data/diagnostics";

import { resolveChatgptConversationAlias } from "../mcp/chatgpt-conversation-aliases.ts";
import { collectRecoveryDiagnostics } from "../router/recovery-diagnostics.ts";
import { errorMessage } from "../shared/error-message.ts";
import { providerRoutingUpdateSchema } from "../shared/provider-routing-contract.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { requestXacpxOrchestration } from "../xacpx/orchestration-client.ts";
import {
    AutoDevelopmentDiagnosticsError,
    lookupAutoDevelopmentTaskEvidence,
    readAutoDevelopmentDiagnostics,
    resolveAutoDevelopmentCodexHome
} from "./autodev-diagnostics.ts";
import { compareSessionInvestigations } from "../mcp/autodev-investigation-compare.ts";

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

const operationBooleanOptionSchema = z.union([z.boolean(), z.stringbool({ truthy: ["true"], falsy: ["false"] })]).describe("A boolean option; HTTP query values use true or false.");

const sessionDiagnosticsOptionsSchema = z
    .object({
        sessionId: z.string().trim().refine((value) => safeAutoDevelopmentSessionId(value) !== null, "Enter a valid AutoDev session ID."),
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
        threadId: z.string().trim().refine((value) => safeAutoDevelopmentSessionId(value) !== null, "Enter a valid AutoDev thread ID.").optional(),
        taskScope: z.string().trim().refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID.").optional(),
        offline: operationBooleanOptionSchema.default(false)
    })
    .strict();

const recentSessionsOptionsSchema = z
    .object({ limit: z.coerce.number().int().min(1).max(SESSION_RECENT_LIMIT).default(SESSION_RECENT_LIMIT) })
    .strict();

const fleetSessionScanOptionsSchema = z
    .object({ limit: z.coerce.number().int().min(1).max(SESSION_FLEET_SCAN_LIMIT).default(10) })
    .strict();

const hookDenialsOptionsSchema = z
    .object({ sinceDays: z.coerce.number().int().min(1).max(SESSION_HOOK_DENIAL_WINDOW_DAYS).default(7) })
    .strict();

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
        taskId: z.string().trim().refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID.")
    })
    .strict();

const MAX_MULTI_VALUE_FILTER = 32;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

function normalizeAttributionTimestamp(raw: string, boundary: "start" | "end"): string {
    const normalized = DATE_ONLY_PATTERN.test(raw)
        ? `${raw}${boundary === "end" ? "T23:59:59.999Z" : "T00:00:00.000Z"}`
        : raw;
    return new Date(Date.parse(normalized)).toISOString();
}

function attributionTimestampSchema(name: string, boundary: "start" | "end") {
    return z
        .string()
        .trim()
        .optional()
        .refine(
            (value) => value === undefined || value === "" || Number.isFinite(Date.parse(DATE_ONLY_PATTERN.test(value) ? `${value}${boundary === "end" ? "T23:59:59.999Z" : "T00:00:00.000Z"}` : value)),
            `The ${name} parameter must be a valid ISO timestamp.`
        )
        .transform((value) => (value === undefined || value === "" ? undefined : normalizeAttributionTimestamp(value, boundary)));
}

function attributionFilterListSchema(maxLength: number) {
    return z
        .union([
            z.string().max(maxLength * MAX_MULTI_VALUE_FILTER).describe("Comma-separated list of values."),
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
        sessionId: z.string().trim().refine((value) => safeAutoDevelopmentSessionId(value) !== null, "Enter a valid AutoDev session ID.").optional(),
        taskId: z.string().trim().refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID.").optional(),
        goalId: z.string().trim().refine((value) => exactGoalId(value) !== null, "Enter a valid AutoDev goal ID.").optional(),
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
    .refine(
        ({ since, until }) => since === undefined || until === undefined || Date.parse(since) <= Date.parse(until),
        { message: "The since parameter must not be after until.", path: ["since"] }
    );

const chatgptConversationLookupOutputSchema = z.union([
    z.object({
        status: z.literal("resolved"),
        sessionId: z.union([z.string().uuid(), z.string().regex(/^native:chatgpt:[0-9a-f]{24}$/u)])
    }).strict(),
    z.object({ status: z.literal("unresolved") }).strict(),
    z.object({ status: z.literal("conflict") }).strict()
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

export type AutoDevelopmentDiagnosticsQuery =
    | ({ readonly kind: "session" } & z.output<typeof sessionDiagnosticsOptionsSchema>)
    | ({ readonly kind: "recent" } & z.output<typeof recentSessionsOptionsSchema>)
    | ({ readonly kind: "scan" } & z.output<typeof fleetSessionScanOptionsSchema>)
    | ({ readonly kind: "hooks" } & z.output<typeof hookDenialsOptionsSchema>);

export interface AutoDevelopmentOperationsOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly request?: typeof requestXacpxOrchestration;
    readonly diagnostics?: (query: AutoDevelopmentDiagnosticsQuery, options?: { readonly environment?: NodeJS.ProcessEnv }) => Promise<unknown>;
}

const nullableString = z.string().nullable();
const providerPrioritySchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal("auto"), z.literal("disabled")]).nullable();
const providerInventorySchema = z
    .object({
        observedAt: z.string(),
        role: z.string(),
        scope: z.enum(["orchestrator", "subagent"]),
        roleEnabled: z.boolean(),
        selection: z
            .object({
                provider: z.string(),
                model: nullableString,
                reasoningEffort: nullableString
            })
            .nullable(),
        providers: z.array(
            z
                .object({
                    id: z.string(),
                    enabled: z.boolean(),
                    enabledForScope: z.boolean(),
                    priorities: z
                        .object({
                            orchestrator: z.object({ configured: providerPrioritySchema, effectiveGroup: z.number().nullable() }).strict(),
                            subagent: z.object({ configured: providerPrioritySchema, effectiveGroup: z.number().nullable() }).strict()
                        })
                        .strict(),
                    assigned: z
                        .object({
                            model: nullableString,
                            modelSource: z.string(),
                            reasoningEffort: nullableString
                        })
                        .strict(),
                    effective: z
                        .object({
                            model: z.string(),
                            reasoningEffort: nullableString,
                            selected: z.boolean()
                        })
                        .nullable(),
                    eligibility: z.object({ status: z.string(), reason: z.string().nullable(), detail: z.string().nullable() }).strict(),
                    discovery: z.object({ status: z.string(), models: z.array(z.record(z.string(), z.unknown())) }).strict(),
                    capacity: z
                        .object({
                            maxConcurrentRequests: z.number().nullable(),
                            limits: z.record(z.string(), z.unknown()).nullable()
                        })
                        .strict(),
                    modelApi: z.unknown().nullable()
                })
                .strict()
        )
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
const investigationComparisonSchema = z
    .object({
        note: z.string(),
        before: investigationSummarySchema,
        after: investigationSummarySchema,
        deltas: z.record(metricNameSchema, z.object({ total: z.number().nullable(), mean: z.number().nullable() }).strict())
    })
    .strict();

type OperationErrorContext = {
    readonly error: (options: { readonly code: string; readonly message: string }) => never;
};

async function execute<T>(context: OperationErrorContext, operation: () => Promise<T>): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        return context.error({
            code: error instanceof AutoDevelopmentDiagnosticsError ? error.code : "autodev_operation_failed",
            message: errorMessage(error)
        });
    }
}

export function createAutoDevelopmentCli({
    environment = process.env,
    request = requestXacpxOrchestration,
    diagnostics = readAutoDevelopmentDiagnostics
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

    return Cli.create("operations", {
        description: "AutoDev first-party operations.",
        version: "1.0.0",
        mcp: { name: "autodev", stateless: true, tools: { discovery: "direct" } }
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
        })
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
                execute({ error }, async () => {
                    const { sessionId, ...queryOptions } = options;
                    return readDiagnostics({ kind: "session", sessionId, ...queryOptions }, sessionDiagnosticsReportSchema);
                })
        })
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
        })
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
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return recoveryDiagnosticsReportSchema.parse(
                        collectRecoveryDiagnostics(resolveAutoDevelopmentCodexHome(environment), options.dirtyOnly)
                    );
                })
        })
        .command("get-delegated-task-lookup", {
            description: "Read the retained, bounded lifecycle evidence for one delegated task.",
            options: delegatedTaskLookupOptionsSchema,
            output: delegatedTaskLookupSchema,
            mcp: { title: "Look up delegated task evidence", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, async () => {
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
                execute({ error }, async () => {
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
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_task", "No retained delegated task matches this ID.");
                        }
                        if (lookup.status === "conflict") {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_api_conflicting_task", "Multiple retained tasks match this ID.");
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
        })
        .command("get-chatgpt-conversation-lookup", {
            description: "Resolve a ChatGPT conversation UUID or supported URL using retained, challenge-verified identity evidence.",
            options: chatgptConversationLookupOptionsSchema,
            output: chatgptConversationLookupOutputSchema,
            mcp: { title: "Look up a verified ChatGPT conversation", annotations: READ_ONLY_MCP_ANNOTATIONS },
            run: ({ options, error }) =>
                execute({ error }, async () => {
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
        });
}
