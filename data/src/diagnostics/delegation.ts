/**
Delegation observability for orchestrator sessions.

An orchestrator is meant to hand discovery, implementation and validation to
XACPX workers rather than do it inline. Whether it did is answered from two
sources:

- the orchestrator's own MCP calls, as its rollout recorded them: how often
  it called `delegate_request`, `delegate_batch` and `peer_delegate`, how often
  it waited in `task_watch`, how many MCP calls it made in all, and which task
  and peer ids the calls' results named;
- the XACPX coordinator's own task records, which are authoritative for a
  task's role and state whenever they are reachable.

Codex Desktop's code-mode `exec` cells may carry only `encrypted_content`, so
the MCP calls are read from the `item_completed` `McpToolCall` events Codex
writes for every call, not from the cell's source.
*/

import {
    isRecord,
    type SessionDelegatedTaskEvidence,
    type SessionDelegationKind,
    type SessionDelegationSummary,
    type SessionDelegationTask,
    type SessionObservedDelegation,
    type SessionPeerRequestEvidence,
    type SessionThreadTrace,
    TERMINAL_TASK_STATUSES,
    XACPX_DELEGATION_TOOLS
} from "@simulatorlife/autodev-core";

const XACPX_SERVER = "xacpx";
/**
The MCP server Codex names its own built-in MCP resource tools after. Its
tools keep their bare names, as the code-mode `exec` source calls them.
*/
const CODEX_BUILTIN_SERVER = "codex";
const CODEX_MCP_BUILTIN_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
const MCP_TOOL_PREFIX = "mcp__";
const XACPX_TOOL_PREFIX = `${MCP_TOOL_PREFIX}${XACPX_SERVER}__`;
const TASK_WATCH_KEY = `${XACPX_TOOL_PREFIX}task_watch`;
const DELEGATION_TOOL_SET: ReadonlySet<string> = new Set(XACPX_DELEGATION_TOOLS);
/**
The peer request states a request cannot leave, as the XACPX peer controller
defines them (`TERMINAL_XACPX_PEER_STATES`).
*/
const TERMINAL_PEER_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "delivered", "cancelled"]);

/**
The key a thread's `tools` count uses for one MCP call: the name the code-mode
source calls it by, `mcp__<server>__<tool>` with the server's dashes folded to
underscores, or the bare name of a Codex built-in MCP resource tool.
*/
export function mcpToolKey(server: string, tool: string): string {
    if (server === CODEX_BUILTIN_SERVER) return tool;
    return `${MCP_TOOL_PREFIX}${server.replaceAll("-", "_")}__${tool}`;
}

/**
Whether a thread's `tools` key names a call routed through MCP.
*/
export function isMcpToolKey(key: string): boolean {
    return key.startsWith(MCP_TOOL_PREFIX) || CODEX_MCP_BUILTIN_TOOLS.has(key);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
    const value = record[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
Record one observation of a task or peer request, keeping the first role
seen and the latest status.
*/
function observe(
    observations: Map<string, SessionObservedDelegation>,
    id: string | null,
    kind: SessionDelegationKind,
    role: string | null,
    status: string | null
): void {
    if (id === null) return;
    const previous = observations.get(id);
    observations.set(id, {
        id,
        kind: previous?.kind ?? kind,
        role: previous?.role ?? role,
        status: status ?? previous?.status ?? null
    });
}

function observeTaskRecord(observations: Map<string, SessionObservedDelegation>, task: unknown): void {
    if (!isRecord(task)) return;
    observe(observations, stringField(task, "taskId"), "task", stringField(task, "role"), stringField(task, "status"));
}

function observeBatch(
    observations: Map<string, SessionObservedDelegation>,
    arguments_: Record<string, unknown>,
    content: Record<string, unknown>
): void {
    const requested = Array.isArray(arguments_.tasks) ? arguments_.tasks : [];
    const created = Array.isArray(content.tasks) ? content.tasks : [];
    for (const entry of created) {
        if (!isRecord(entry)) continue;
        const index = typeof entry.index === "number" ? entry.index : -1;
        const request = requested[index];
        const role = isRecord(request) ? (stringField(request, "role") ?? stringField(request, "targetAgent")) : null;
        observe(observations, stringField(entry, "taskId"), "task", role, stringField(entry, "status"));
    }
}

/**
Fold one `xacpx` MCP call's arguments and structured result into the thread's
observed tasks and peer requests. A call without a structured result names
nothing.
*/
export function observeXacpxCall(observations: Map<string, SessionObservedDelegation>, item: Record<string, unknown>): void {
    if (item.server !== XACPX_SERVER || typeof item.tool !== "string") return;
    const result = isRecord(item.result) ? item.result : null;
    const content = result !== null && isRecord(result.structuredContent) ? result.structuredContent : null;
    if (content === null) return;
    const arguments_ = isRecord(item.arguments) ? item.arguments : {};
    const requestedRole = stringField(arguments_, "role") ?? stringField(arguments_, "targetAgent");
    switch (item.tool) {
        case "delegate_request": {
            observe(observations, stringField(content, "taskId"), "task", requestedRole, stringField(content, "status"));
            return;
        }
        case "delegate_batch": {
            observeBatch(observations, arguments_, content);
            return;
        }
        case "peer_delegate": {
            const peer = isRecord(content.request) ? content.request : content;
            observe(observations, stringField(peer, "requestId"), "peer", stringField(arguments_, "targetAlias"), stringField(peer, "status"));
            return;
        }
        case "task_watch":
        case "task_get": {
            observeTaskRecord(observations, content.task);
            return;
        }
        case "peer_watch":
        case "peer_get": {
            const peer = isRecord(content.request) ? content.request : null;
            if (peer !== null) observe(observations, stringField(peer, "requestId"), "peer", null, stringField(peer, "status"));
            break;
        }
        default:
    }
}

function isTerminalStatus(kind: SessionDelegationKind, status: string | null): boolean {
    if (status === null) return false;
    return kind === "peer" ? TERMINAL_PEER_STATUSES.has(status) : (TERMINAL_TASK_STATUSES as ReadonlySet<string>).has(status);
}

/**
The coordinator's records a delegation summary joins: the session's delegated
tasks and peer requests, keyed by id.
*/
export interface CoordinatorDelegationRecords {
    readonly tasks: ReadonlyMap<string, SessionDelegatedTaskEvidence>;
    readonly peers: ReadonlyMap<string, SessionPeerRequestEvidence>;
}

export function coordinatorDelegationRecords(
    tasks: readonly SessionDelegatedTaskEvidence[],
    peers: readonly SessionPeerRequestEvidence[]
): CoordinatorDelegationRecords {
    return {
        tasks: new Map(tasks.map((task) => [task.taskId, task])),
        peers: new Map(peers.map((peer) => [peer.requestId, peer]))
    };
}

/**
The coordinator records the session delegated itself, not the ones its
workers delegated in turn: a record is a nested delegation when its
coordinator is another record's worker session.
*/
function topLevelCoordinatorIds(records: CoordinatorDelegationRecords): string[] {
    const workerSessions = new Set<string>();
    for (const task of records.tasks.values()) if (task.workerSession) workerSessions.add(task.workerSession);
    for (const peer of records.peers.values()) if (peer.targetTransportSession) workerSessions.add(peer.targetTransportSession);
    return [
        ...records.tasks
            .values()
            .filter((task) => !workerSessions.has(task.coordinatorSession))
            .map((task) => task.taskId),
        ...records.peers
            .values()
            .filter((peer) => !workerSessions.has(peer.coordinatorSession))
            .map((peer) => peer.requestId)
    ];
}

function delegationTask(
    id: string,
    observed: SessionObservedDelegation | undefined,
    records: CoordinatorDelegationRecords
): SessionDelegationTask | null {
    const task = records.tasks.get(id);
    if (task) {
        return {
            id,
            kind: "task",
            role: task.role,
            status: task.status,
            terminal: isTerminalStatus("task", task.status),
            statusSource: "coordinator",
            failureKind: task.failureKind ?? null
        };
    }
    const peer = records.peers.get(id);
    if (peer) {
        return {
            id,
            kind: "peer",
            role: peer.targetAlias,
            status: peer.status,
            terminal: isTerminalStatus("peer", peer.status),
            statusSource: "coordinator",
            failureKind: null
        };
    }
    if (!observed) return null;
    return {
        id,
        kind: observed.kind,
        role: observed.role,
        status: observed.status,
        terminal: isTerminalStatus(observed.kind, observed.status),
        statusSource: "rollout",
        failureKind: null
    };
}

/**
Whether the orchestrator delegated, read from its root threads' MCP calls and
joined with the coordinator's records.

The counts are null when no root thread covers the session; the tasks are
still listed from the coordinator's records, because the coordinator saw them
whatever the orchestrator's host recorded.
*/
export function summarizeDelegation(threads: readonly SessionThreadTrace[], records: CoordinatorDelegationRecords): SessionDelegationSummary {
    const roots = threads.filter((thread) => thread.parentId === null);
    const observed = new Map<string, SessionObservedDelegation>();
    for (const thread of roots) {
        const entries = thread.observedDelegations ?? [];
        for (const entry of entries) observe(observed, entry.id, entry.kind, entry.role, entry.status);
    }
    const ids = [...new Set([...observed.keys(), ...topLevelCoordinatorIds(records)])];
    const tasks = ids.map((id) => delegationTask(id, observed.get(id), records)).filter((task): task is SessionDelegationTask => task !== null);
    if (roots.length === 0) {
        return {
            coverage: "not_covered",
            delegationCalls: null,
            delegationCallsByTool: {},
            taskWatchCalls: null,
            orchestratorMcpCalls: null,
            inlineMcpCalls: null,
            tasks
        };
    }
    const delegationCallsByTool: Record<string, number> = {};
    let delegationCalls = 0;
    let taskWatchCalls = 0;
    let orchestratorMcpCalls = 0;
    let xacpxCalls = 0;
    for (const thread of roots) {
        for (const [key, count] of Object.entries(thread.tools)) {
            if (!isMcpToolKey(key)) continue;
            orchestratorMcpCalls += count;
            if (!key.startsWith(XACPX_TOOL_PREFIX)) continue;
            xacpxCalls += count;
            if (key === TASK_WATCH_KEY) taskWatchCalls += count;
            const tool = key.slice(XACPX_TOOL_PREFIX.length);
            if (!DELEGATION_TOOL_SET.has(tool)) continue;
            delegationCalls += count;
            delegationCallsByTool[tool] = (delegationCallsByTool[tool] ?? 0) + count;
        }
    }
    return {
        coverage: "observed",
        delegationCalls,
        delegationCallsByTool,
        taskWatchCalls,
        orchestratorMcpCalls,
        inlineMcpCalls: orchestratorMcpCalls - xacpxCalls,
        tasks
    };
}

/**
The task and peer ids the root threads' MCP calls named.
*/
export function observedDelegationIds(threads: readonly SessionThreadTrace[]): Set<string> {
    const ids = new Set<string>();
    for (const thread of threads) {
        if (thread.parentId !== null) continue;
        const entries = thread.observedDelegations ?? [];
        for (const entry of entries) ids.add(entry.id);
    }
    return ids;
}
