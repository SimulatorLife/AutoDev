import { homedir } from "node:os";
import path from "node:path";

import { type DelegatedTaskLookup, exactTaskId, safeAutoDevelopmentSessionId } from "@simulatorlife/autodev-core";
import {
    buildSessionDiagnosticsReport,
    hookDenialsResponse,
    listRecentSessionsResponse,
    rolloutRoots,
    scanRecentSessions,
    type TaskReportScope
} from "@simulatorlife/autodev-data/diagnostics";

import { getRouterStatusSource } from "../router/status-client.ts";
import { coordinatorJournalDirectory, lookupRetainedTaskEvidence } from "../router/xacpx-journal.ts";
import type { AutoDevelopmentDiagnosticsQuery } from "./autodev.ts";

export interface AutoDevelopmentDiagnosticsOptions {
    readonly environment?: NodeJS.ProcessEnv;
    /**
    Internal operation capability, not a caller-selected query option.
    */
    readonly includeNativeTranscript?: boolean;
}

export class AutoDevelopmentDiagnosticsError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "AutoDevelopmentDiagnosticsError";
        this.code = code;
    }
}

const DEFAULT_ROUTER_LOG = "codex-model-router.launchd.err.log";

export function diagnosticsRouterLog(codexHome: string): string {
    return path.join(codexHome, "run", DEFAULT_ROUTER_LOG);
}

export function resolveAutoDevelopmentCodexHome(environment: NodeJS.ProcessEnv): string {
    const configured = environment.CODEX_HOME?.trim();
    if (configured) return configured;
    const home = environment.HOME?.trim() || homedir();
    return path.join(home, ".codex");
}

export function lookupAutoDevelopmentTaskEvidence(taskId: string, codexHomeDirectory: string): DelegatedTaskLookup {
    try {
        return lookupRetainedTaskEvidence(coordinatorJournalDirectory(codexHomeDirectory), taskId);
    } catch {
        throw new AutoDevelopmentDiagnosticsError("autodev_task_lookup_unavailable", "Retained coordinator task evidence could not be fully read.");
    }
}

function taskReportScope(taskScope: string | undefined, sessionId: string, root: string): TaskReportScope | null {
    if (taskScope === undefined) return null;
    const taskId = exactTaskId(taskScope);
    if (taskId === null) throw new AutoDevelopmentDiagnosticsError("autodev_control_api_invalid_task_id", "Invalid delegated task ID.");

    const lookup = lookupAutoDevelopmentTaskEvidence(taskId, root);
    if (lookup.status === "unresolved")
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_task", "No retained delegated task matches this ID.");
    if (lookup.status === "conflict")
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_conflicting_task", "Multiple retained tasks match this ID.");
    const task = lookup.task;
    if (task.workerSession !== sessionId)
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_task_session_mismatch", "That task did not run in this session.");
    return {
        taskId: task.taskId,
        parentSessionId: task.coordinatorSession,
        workerSession: task.workerSession,
        startedAt: task.admittedAt ?? task.createdAt,
        endedAt: task.endedAt,
        sharedWorker: task.sharedWorker
    };
}

/**
The canonical thread identity of a diagnostics query, or null when the query
names no thread.
*/
function diagnosticsThreadId(threadId: string | undefined): string | null {
    if (threadId === undefined) return null;
    const safeThreadId = safeAutoDevelopmentSessionId(threadId);
    if (!safeThreadId)
        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_invalid_thread_id", "The thread id is not a valid AutoDev session identity.");
    return safeThreadId;
}

/**
The diagnostics report for one query kind. The report is produced by the
Runtime's data engine; the gateway authenticates the caller before Incur
invokes this function, and the Control API router status source remains
in-process when Runtime hosts the API.
*/
function diagnosticsReport(
    query: AutoDevelopmentDiagnosticsQuery,
    root: string,
    routerLog: string,
    environment: NodeJS.ProcessEnv,
    shouldIncludeNativeTranscript: boolean
): Promise<{ report: unknown }> {
    switch (query.kind) {
        case "session": {
            const sessionId = safeAutoDevelopmentSessionId(query.sessionId);
            if (!sessionId)
                throw new AutoDevelopmentDiagnosticsError(
                    "autodev_control_api_invalid_session_id",
                    "The session id is not a valid AutoDev session identity."
                );
            const threadId = diagnosticsThreadId(query.threadId);
            const taskScope = taskReportScope(query.taskScope, sessionId, root);
            const routerStatus = getRouterStatusSource();
            const claudeProjectsRoot = shouldIncludeNativeTranscript ? path.join(homedir(), ".claude", "projects") : undefined;
            return Promise.resolve({
                report: buildSessionDiagnosticsReport({
                    id: sessionId,
                    codexHome: root,
                    routerLog,
                    ...(claudeProjectsRoot !== undefined && { claudeProjectsRoot }),
                    offline: query.offline,
                    includeEfficiency: query.includeEfficiency,
                    includeEvents: query.includeEvents,
                    eventsLimit: query.eventsLimit,
                    eventsOffset: query.eventsOffset,
                    includeItems: query.includeItems,
                    itemsLimit: query.itemsLimit,
                    itemsOffset: query.itemsOffset,
                    changesLimit: query.changesLimit,
                    changesOffset: query.changesOffset,
                    ...(threadId !== null && { threadId }),
                    ...(environment.AUTODEV_INTERNAL_REPO_ROOT?.trim() && { repoRoot: environment.AUTODEV_INTERNAL_REPO_ROOT.trim() }),
                    ...(taskScope !== null && { taskScope }),
                    ...(routerStatus !== null && { routerStatus })
                })
            });
        }
        case "recent": {
            return Promise.resolve({ report: listRecentSessionsResponse(rolloutRoots(root), query.limit, routerLog, root) });
        }
        case "scan": {
            const claudeProjectsRoot = shouldIncludeNativeTranscript ? path.join(homedir(), ".claude", "projects") : undefined;
            return Promise.resolve({
                report: scanRecentSessions({
                    codexHome: root,
                    routerLog,
                    limit: query.limit,
                    ...(claudeProjectsRoot !== undefined && { claudeProjectsRoot })
                })
            });
        }
        case "hooks": {
            return Promise.resolve({ report: hookDenialsResponse(root, { sinceDays: query.sinceDays }) });
        }
        default: {
            return Promise.reject(new Error("Unsupported AutoDev diagnostics query."));
        }
    }
}

export async function readAutoDevelopmentDiagnostics(
    query: AutoDevelopmentDiagnosticsQuery,
    { environment = process.env, includeNativeTranscript = false }: AutoDevelopmentDiagnosticsOptions = {}
): Promise<unknown> {
    const root = resolveAutoDevelopmentCodexHome(environment);
    const routerLog = diagnosticsRouterLog(root);
    const { report } = await diagnosticsReport(query, root, routerLog, environment, includeNativeTranscript);
    return report;
}
