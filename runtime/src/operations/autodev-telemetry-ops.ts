/**
Diagnostics, status, recovery, attribution, and search operations for the
canonical AutoDev CLI.
*/

import {
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    CHANGE_ATTRIBUTION_PAGE_LIMIT,
    CONTROL_API_CONTRACT,
    CONTROL_API_CONTRACT_OPERATION_NAME,
    CONTROL_API_SEARCH_OPERATION_NAME,
    controlApiContractResponseSchema,
    controlApiQualificationResponseSchema,
    controlApiRuntimeResponseSchema,
    controlApiSearchQuerySchema,
    controlApiSearchResponseSchema,
    DELEGATED_TASK_LIST_LIMIT,
    delegatedTaskListSchema,
    delegatedTaskLookupSchema,
    exactGoalId,
    exactTaskId,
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
    sessionDiagnosticsReportSchema,
    sessionFleetScanResponseSchema,
    sessionHookDenialsResponseSchema,
    sessionRecentListResponseSchema
} from "@simulatorlife/autodev-core";
import { queryChangeAttribution } from "@simulatorlife/autodev-data/diagnostics";
import { type Cli, z } from "incur";

import { QualificationRunUnavailableError, qualificationView } from "../control-api/qualification.ts";
import { readControlApiRuntimeStatus, readHostPressure } from "../control-api/runtime-status.ts";
import { collectRecoveryDiagnostics } from "../router/recovery-diagnostics.ts";
import { routerRuntimeStatusSchema } from "../router/status.ts";
import { fetchRouterStatus } from "../router/status-client.ts";
import {
    coordinatorJournalDirectory,
    listRetainedTaskEvidence,
    lookupRetainedScopedTaskEvidence,
    UNAVAILABLE_TASK_DIAGNOSTICS
} from "../router/xacpx-journal.ts";
import type { ScopedCoordinatorTaskLookup } from "../shared/scoped-task-evidence.ts";
import {
    AutoDevelopmentDiagnosticsError,
    type AutoDevelopmentDiagnosticsOptions,
    lookupAutoDevelopmentTaskEvidence,
    resolveAutoDevelopmentCodexHome
} from "./autodev-diagnostics.ts";
import { execute, READ_ONLY_MCP_ANNOTATIONS, requireHostRecordAccess, resolveAutoDevelopmentMcpScope } from "./autodev-helpers.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";
import { executeAutoDevelopmentSearch, renderAutoDevelopmentSearch } from "./search.ts";

const MAX_MULTI_VALUE_FILTER = 32;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

const operationBooleanOptionSchema = z
    .union([z.boolean(), z.stringbool({ truthy: ["true"], falsy: ["false"] })])
    .describe("A boolean option; HTTP query values use true or false.");

export const sessionDiagnosticsOptionsSchema = z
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
    .object({
        limit: z.coerce.number().int().min(1).max(SESSION_RECENT_LIMIT).default(SESSION_RECENT_LIMIT)
    })
    .strict();

const fleetSessionScanOptionsSchema = z
    .object({
        limit: z.coerce.number().int().min(1).max(SESSION_FLEET_SCAN_LIMIT).default(10)
    })
    .strict();

const hookDenialsOptionsSchema = z
    .object({
        sinceDays: z.coerce.number().int().min(1).max(SESSION_HOOK_DENIAL_WINDOW_DAYS).default(7)
    })
    .strict();

const recoveryDiagnosticsOptionsSchema = z.object({ dirtyOnly: operationBooleanOptionSchema.default(false) }).strict();

const delegatedTaskLookupOptionsSchema = z
    .object({
        taskId: z
            .string()
            .trim()
            .refine((value) => exactTaskId(value) !== null, "Enter a valid delegated task ID."),
        includeDiagnostics: operationBooleanOptionSchema
            .optional()
            .describe("Request bounded numeric native evidence only for a trusted scoped MCP task, when available.")
    })
    .strict();

const delegatedTaskListOptionsSchema = z
    .object({
        limit: z.coerce.number().int().min(1).max(DELEGATED_TASK_LIST_LIMIT).default(20)
    })
    .strict();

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

export type AutoDevelopmentDiagnosticsQuery =
    | ({ readonly kind: "session" } & z.output<typeof sessionDiagnosticsOptionsSchema>)
    | ({ readonly kind: "recent" } & z.output<typeof recentSessionsOptionsSchema>)
    | ({ readonly kind: "scan" } & z.output<typeof fleetSessionScanOptionsSchema>)
    | ({ readonly kind: "hooks" } & z.output<typeof hookDenialsOptionsSchema>);

export interface TelemetryOperationsContext {
    readonly environment: NodeJS.ProcessEnv;
    readonly diagnostics: (query: AutoDevelopmentDiagnosticsQuery, options?: AutoDevelopmentDiagnosticsOptions) => Promise<unknown>;
    readonly fullDiagnosticsAccess: boolean;
    readonly scopedTaskEvidence?: ScopedCoordinatorTaskLookup | undefined;
}

export function createSessionDiagnosticsReader({ environment, diagnostics, fullDiagnosticsAccess }: TelemetryOperationsContext) {
    return async <T extends z.ZodType>(
        query: AutoDevelopmentDiagnosticsQuery,
        outputSchema: T,
        { includeNativeTranscript = false }: Pick<AutoDevelopmentDiagnosticsOptions, "includeNativeTranscript"> = {}
    ): Promise<z.output<T>> => {
        resolveAutoDevelopmentMcpScope(environment);
        requireHostRecordAccess(fullDiagnosticsAccess);
        return outputSchema.parse(await diagnostics(query, { environment, includeNativeTranscript }));
    };
}

/**
Whose retained tasks this call may read: the authenticated gateway binding's
own, or null for the operator, who may read all of them.
*/
function resolveTaskReadScope(context: TelemetryOperationsContext, isMcp: boolean): ScopedCoordinatorTaskLookup | null {
    const { workspace, coordinatorSession } = resolveAutoDevelopmentMcpScope(context.environment);
    if (context.fullDiagnosticsAccess) return null;
    const scope = context.scopedTaskEvidence;
    if (isMcp && scope?.workspace === workspace && scope.coordinatorSession === coordinatorSession) return scope;
    throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "Delegated task evidence requires an authorized diagnostic scope.");
}

function readTaskEvidence<T>(read: () => T): T {
    try {
        return read();
    } catch {
        throw new AutoDevelopmentDiagnosticsError("autodev_task_lookup_unavailable", "Retained coordinator task evidence could not be fully read.");
    }
}

export function registerTelemetryAndStatusOperations(operations: Cli.Cli, context: TelemetryOperationsContext): void {
    const { environment } = context;
    const readDiagnostics = createSessionDiagnosticsReader(context);

    operations
        .command("get-router-status", {
            description: "Read current operational Router status without historical telemetry or routing event bodies.",
            options: z.object({}).strict(),
            output: routerRuntimeStatusSchema,
            mcp: {
                title: "Get AutoDev Router status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return routerRuntimeStatusSchema.parse(await fetchRouterStatus(environment));
                })
        })
        .command("get-runtime-status", {
            description:
                "Read the source-backed Runtime lifecycle, concurrency, live activity, telemetry observation status, and how busy the whole computer is.",
            options: z.object({}).strict(),
            output: controlApiRuntimeResponseSchema,
            mcp: {
                title: "Get AutoDev Runtime status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireHostRecordAccess(context.fullDiagnosticsAccess);
                    const hostPressure = await readHostPressure(resolveAutoDevelopmentCodexHome(environment));
                    return readControlApiRuntimeStatus(Date.now(), hostPressure);
                })
        })
        .command("get-qualification-status", {
            description: "Read the last recorded qualification report and whether it is stale for the installed Runtime generation.",
            options: z.object({}).strict(),
            output: controlApiQualificationResponseSchema,
            mcp: {
                title: "Get AutoDev qualification status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireHostRecordAccess(context.fullDiagnosticsAccess);
                    try {
                        return controlApiQualificationResponseSchema.parse(
                            qualificationView(resolveAutoDevelopmentCodexHome(environment), environment)
                        );
                    } catch (handlerError) {
                        if (handlerError instanceof QualificationRunUnavailableError) {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_control_qualification_unavailable",
                                "The recorded qualification run is unreadable."
                            );
                        }
                        throw handlerError;
                    }
                })
        })
        .command(CONTROL_API_CONTRACT_OPERATION_NAME, {
            description: "Read the current Control API contract identifier and version.",
            options: z.object({}).strict(),
            output: controlApiContractResponseSchema,
            mcp: {
                title: "Get AutoDev API contract",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    return controlApiContractResponseSchema.parse(CONTROL_API_CONTRACT);
                })
        })
        .command("get-session-diagnostics", {
            description: [
                "Read a bounded, redacted diagnostics report for one session or thread from the Runtime diagnostics engine.",
                "Authorized detailed reports may contain redacted excerpts; gateway scope alone is not authorization to read them."
            ].join(" "),
            options: sessionDiagnosticsOptionsSchema,
            output: sessionDiagnosticsReportSchema,
            mcp: {
                title: "Get AutoDev session diagnostics",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const { sessionId, ...queryOptions } = options;
                    return readDiagnostics({ kind: "session", sessionId, ...queryOptions }, sessionDiagnosticsReportSchema, {
                        includeNativeTranscript: true
                    });
                })
        })
        .command("list-recent-sessions", {
            description: "List the newest bounded session summaries from the Runtime diagnostics engine.",
            options: recentSessionsOptionsSchema,
            output: sessionRecentListResponseSchema,
            mcp: {
                title: "List recent AutoDev sessions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "recent", limit: options.limit }, sessionRecentListResponseSchema))
        })
        .command("get-recent-session-scan", {
            description: "Read the bounded fleet diagnostics scan from the Runtime diagnostics engine.",
            options: fleetSessionScanOptionsSchema,
            output: sessionFleetScanResponseSchema,
            mcp: {
                title: "Scan recent AutoDev sessions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () =>
                    readDiagnostics({ kind: "scan", limit: options.limit }, sessionFleetScanResponseSchema, {
                        includeNativeTranscript: true
                    })
                )
        })
        .command("list-hook-denials", {
            description: "Read the Runtime's PreToolUse denial summary for a bounded number of days.",
            options: hookDenialsOptionsSchema,
            output: sessionHookDenialsResponseSchema,
            mcp: {
                title: "List recent AutoDev hook denials",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => readDiagnostics({ kind: "hooks", sinceDays: options.sinceDays }, sessionHookDenialsResponseSchema))
        })
        .command("get-recovery-diagnostics", {
            description: "Read retained XACPX coordinator, command lease, and specialized turn recovery evidence.",
            options: recoveryDiagnosticsOptionsSchema,
            output: recoveryDiagnosticsReportSchema,
            mcp: {
                title: "Read XACPX recovery diagnostics",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireHostRecordAccess(context.fullDiagnosticsAccess);
                    return recoveryDiagnosticsReportSchema.parse(
                        collectRecoveryDiagnostics(resolveAutoDevelopmentCodexHome(environment), { dirtyOnly: options.dirtyOnly, environment })
                    );
                })
        })
        .command("get-delegated-task-lookup", {
            description: "Read the retained, bounded lifecycle evidence for one delegated task.",
            options: delegatedTaskLookupOptionsSchema,
            output: delegatedTaskLookupSchema,
            mcp: {
                title: "Look up delegated task evidence",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error, mcp }) =>
                execute({ error }, () => {
                    const scope = resolveTaskReadScope(context, mcp !== undefined);
                    const root = resolveAutoDevelopmentCodexHome(environment);
                    const shouldIncludeDiagnostics = options.includeDiagnostics === true;
                    return readTaskEvidence(() => {
                        if (scope) {
                            return delegatedTaskLookupSchema.parse(
                                lookupRetainedScopedTaskEvidence(
                                    coordinatorJournalDirectory(root),
                                    scope,
                                    options.taskId,
                                    shouldIncludeDiagnostics ? root : null
                                )
                            );
                        }
                        const lifecycle = lookupAutoDevelopmentTaskEvidence(options.taskId, root);
                        // The operator's global lookup does not carry an
                        // authenticated scoped admission for a native read.
                        return delegatedTaskLookupSchema.parse(
                            shouldIncludeDiagnostics && lifecycle.status === "resolved"
                                ? { ...lifecycle, ...UNAVAILABLE_TASK_DIAGNOSTICS }
                                : lifecycle
                        );
                    });
                })
        })
        .command("list-delegated-tasks", {
            description: "List the newest retained delegated tasks with totals by status. Metadata only: no prompts, outputs or commands.",
            options: delegatedTaskListOptionsSchema,
            output: delegatedTaskListSchema,
            mcp: {
                title: "List delegated tasks",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error, mcp }) =>
                execute({ error }, () => {
                    const scope = resolveTaskReadScope(context, mcp !== undefined);
                    const root = coordinatorJournalDirectory(resolveAutoDevelopmentCodexHome(environment));
                    return readTaskEvidence(() => delegatedTaskListSchema.parse(listRetainedTaskEvidence(root, scope, options.limit)));
                })
        })
        .command("get-change-attribution", {
            description: "Read scoped, privacy-filtered file and commit change attribution evidence.",
            options: changeAttributionOptionsSchema,
            output: sessionChangeAttributionReportSchema,
            mcp: {
                title: "Read change attribution",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireHostRecordAccess(context.fullDiagnosticsAccess);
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
                            ...(options.sessionId !== undefined && {
                                sessionId: options.sessionId
                            }),
                            ...(taskWindow !== undefined && { taskWindow }),
                            ...(options.goalId !== undefined && {
                                goalId: options.goalId
                            }),
                            ...(options.workspace !== undefined && {
                                workspace: options.workspace
                            }),
                            ...(options.role !== undefined && {
                                role: options.role
                            }),
                            ...(options.provider !== undefined && {
                                provider: options.provider
                            }),
                            ...(options.model !== undefined && {
                                model: options.model
                            }),
                            ...(options.since !== undefined && {
                                since: options.since
                            }),
                            ...(options.until !== undefined && {
                                until: options.until
                            }),
                            limit: options.limit,
                            offset: options.offset
                        })
                    );
                })
        })
        .command(CONTROL_API_SEARCH_OPERATION_NAME, {
            description:
                "Search free-form across AutoDev goals, sessions, delegated tasks, workspaces, providers, models, roles, MCP servers, skills, tools, prompts, and hooks without selecting an entity type.",
            options: registerAutoDevelopmentOperationPolicy(controlApiSearchQuerySchema, { readOnly: true }),
            output: controlApiSearchResponseSchema,
            mcp: {
                title: "Search AutoDev resources",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            render: (response) => renderAutoDevelopmentSearch(response),
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    requireHostRecordAccess(context.fullDiagnosticsAccess);
                    return executeAutoDevelopmentSearch({
                        query: options.query,
                        limit: options.limit,
                        repositoryRoot: scope.workspace,
                        environment
                    });
                })
        });
}
