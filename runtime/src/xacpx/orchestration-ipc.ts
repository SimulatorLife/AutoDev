/**
Canonical AutoDev XACPX Orchestration IPC server.

Speaks `@ganglion/xacpx`'s Unix-domain-socket JSON-lines RPC protocol so the
official `xacpx mcp-stdio` frontend (reached through Supergateway by ChatGPT,
Codex, Claude, Antigravity, Copilot, and any other authorized orchestrator)
delegates directly through AutoDev's single `XacpxSessionManager` authority.

Security invariants enforced at this boundary:
- Role validation: unknown roles and orchestrator escalation (`role: "orchestrator"`)
  are denied fail-closed.
- Workspace confinement: delegated working directories must reside inside the
  coordinator's authorized workspace (resolved with realpath).
- Child ownership: every coordinator session can inspect, watch, message, approve,
  or cancel only tasks and child sessions it owns.
- Concurrency limits: active child turns per coordinator are bounded without
  leaking slots on rejection, failure, or cancellation.
- Delegated permissions: every child runs with its own canonical role contract,
  role-specific prompt, and ACP permission enforcement.
*/

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";
import {
  type AgentLaunchRejection,
  recordAgentLaunchStage
} from "@simulatorlife/autodev-runtime/router/telemetry";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import {
  orchestrationCoordinatorSession,
  orchestrationPeerRequestId,
  isReadOnlyXacpxRpc,
  sameXacpxCoordinatorSession,
  stableXacpxCoordinatorSession
} from "../shared/xacpx-coordinator-session.ts";
import {
  inspectCoordinatorCheckpoint,
  openXacpxCoordinatorJournal,
  reconcileLegacyCoordinatorCheckpoint,
  XACPX_COORDINATOR_JOURNAL_ENV,
  type XacpxCoordinatorCheckpoint,
  type XacpxOperatorRecoveryRequest
} from "./coordinator-journal.ts";
import {
  AcpSessionCleanupFailure,
  AcpTurnFailure,
  type PinnedSessionRecord,
  renderRoleSystemPrompt,
  type SessionTurnResult,
  validateDelegatedRole,
  validateDelegatedWorkspace,
  type XacpxSessionManager
} from "./manager.ts";
import {
  DISCOVERY_ALLOWED_PEER_RPC_METHODS,
  PEER_RPC_METHODS,
  PeerDelegationController
} from "./peer-delegation.ts";

export type {
  XacpxPeerEndpointRef,
  XacpxPeerRequestRecord,
  XacpxPeerRequestStatus,
  XacpxPeerWatchResult
} from "./peer-delegation.ts";

export type XacpxTaskStatus =
  | "needs_confirmation"
  | "queued"
  | "running"
  | "blocked"
  | "waiting_for_human"
  | "completed"
  | "failed"
  | "cancelled";

export interface XacpxTaskEventRecord {
  readonly seq: number;
  readonly at: string;
  readonly type:
    | "created"
    | "progress"
    | "status_changed"
    | "attention_required"
    | "cancel_requested";
  readonly status?: XacpxTaskStatus;
  readonly summary?: string;
  readonly message?: string;
}

export interface XacpxTaskRecord {
  taskId: string;
  sourceHandle: string;
  sourceKind: "coordinator";
  coordinatorSession: string;
  workerSession: string;
  workspace: string;
  cwd: string;
  targetAgent: string;
  role: string;
  task: string;
  status: XacpxTaskStatus;
  summary: string;
  resultText: string;
  createdAt: string;
  updatedAt: string;
  cancelRequestedAt?: string;
  cancelCompletedAt?: string;
  groupId?: string;
  ephemeralWorkerSession?: boolean;
  eventSeq: number;
  events: XacpxTaskEventRecord[];
}

interface DelegatedExecution {
  readonly controller: AbortController;
  readonly finished: Promise<void>;
  cancellation?: Promise<{ readonly error: unknown } | undefined>;
  isFinishing: boolean;
}

type DelegatedTurnOutcome =
  | { readonly result: SessionTurnResult }
  | { readonly error: unknown };

interface RegisteredCoordinator {
  readonly coordinatorSession: string;
  readonly workspace?: string;
  readonly workspaceRoot?: string;
  readonly createdAt: string;
  updatedAt: string;
}

interface OrchestrationGroupRecord {
  readonly groupId: string;
  readonly coordinatorSession: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RpcRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

interface RpcSuccess {
  id: string;
  ok: true;
  result: unknown;
}

interface RpcError {
  id: string;
  ok: false;
  error: { code: string; message: string };
}

class OrchestrationRpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface XacpxOrchestrationIpcOptions {
  readonly socketPath: string;
  readonly manager: XacpxSessionManager;
  /** Catalogue startup may register an identity, but cannot launch agents. */
  readonly discoveryOnly?: boolean;
  readonly authorizedWorkspaceRoot?: string | null;
  readonly maxConcurrentChildrenPerCoordinator?: number;
  readonly repositoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly coordinatorJournalDirectory?: string;
}

export interface XacpxOrchestrationIpcHandle {
  readonly socketPath: string;
  readonly server: Server;
  /** Invoked only by the authenticated ingress management channel, never MCP RPC. */
  operatorRecovery(request: XacpxOperatorRecoveryRequest): unknown;
  close(): Promise<void>;
}

const TERMINAL_STATUSES = new Set<XacpxTaskStatus>([
  "completed",
  "failed",
  "cancelled"
]);
const ACTIVE_STATUSES = new Set<XacpxTaskStatus>([
  "queued",
  "running",
  "blocked",
  "waiting_for_human"
]);
const MAX_WATCH_TIMEOUT_MS = 60_000;
const DEFAULT_WATCH_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_CONCURRENT_CHILDREN = 4;



function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function isTerminal(status: XacpxTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
Start AutoDev's canonical XACPX orchestration Unix-socket IPC server backed by
`XacpxSessionManager`.
*/
function ignoreOrchestrationServerError(): void {
  // Post-listen socket errors are absorbed so transient accept failures do not
  // crash the orchestration IPC server.
}

export async function startXacpxOrchestrationIpcServer(
  options: XacpxOrchestrationIpcOptions
): Promise<XacpxOrchestrationIpcHandle> {
  const { socketPath, manager } = options;
  const maxConcurrent =
    options.maxConcurrentChildrenPerCoordinator ??
    DEFAULT_MAX_CONCURRENT_CHILDREN;
  const repositoryRoot =
    options.repositoryRoot ??
    resolveRuntimeSourceRoot(
      import.meta.dirname,
      options.env?.AUTODEV_REPO_ROOT
    );
  const environment = options.env ?? process.env;
  const globalWorkspaceRoot = options.authorizedWorkspaceRoot?.trim() || null;

  const coordinators = new Map<string, RegisteredCoordinator>();
  const tasks = new Map<string, XacpxTaskRecord>();
  const latestTaskByWorker = new Map<string, XacpxTaskRecord>();
  const groups = new Map<string, OrchestrationGroupRecord>();
  const executions = new Map<string, DelegatedExecution>();
  const waiters = new Map<string, Set<() => void>>();
  const workerOperations = new Map<string, Set<Promise<void>>>();
  const workerTurnTails = new Map<string, Promise<void>>();
  const workerToCoordinator = new Map<string, string>();
  const sockets = new Set<Socket>();
  const activeRpcRequests = new Map<Promise<void>, string | null>();
  const journalRoot = options.discoveryOnly ? undefined :
    options.coordinatorJournalDirectory ?? environment[XACPX_COORDINATOR_JOURNAL_ENV];
  const journals = new Map<string, ReturnType<typeof openXacpxCoordinatorJournal>>();
  const mayHaveExecuted = new Set<string>();
  const quarantined = new Set<string>();
  const recoveryTickets = new Map<string, string[]>();
  const receiptRecovery = new Set<string>();
  const closingCoordinators = new Set<string>();
  const persistenceFailures = new Set<string>();
  let closing = false;

  const persistCoordinator = (identity: string, required = true): void => {
    const session = stableXacpxCoordinatorSession(identity);
    const journal = journals.get(session);
    if (!journal) return;
    const coordinator = coordinators.get(session);
    if (!coordinator?.workspaceRoot) throw new Error("XACPX coordinator has no journal workspace.");
    try {
      const checkpoint: XacpxCoordinatorCheckpoint = {
        version: 1,
        coordinatorSession: session,
        workspaceRoot: coordinator.workspaceRoot,
        createdAt: coordinator.createdAt,
        mayHaveExecuted: mayHaveExecuted.has(session),
        ...(recoveryTickets.has(session) && { recoveryTickets: recoveryTickets.get(session)! }),
        tasks: tasks.values().filter((task) => task.coordinatorSession === session).toArray(),
        groups: groups.values().filter((group) => group.coordinatorSession === session).toArray(),
        peers: peerController.snapshot(session)
      };
      journal.save(checkpoint);
      persistenceFailures.delete(session);
    } catch {
      persistenceFailures.add(session);
      if (required)
        throw new OrchestrationRpcError("ORCHESTRATION_CHECKPOINT_UNAVAILABLE", "The XACPX coordinator could not durably record its operation.");
    }
  };

  function publishCleanCheckpoint(session: string): void {
    const journal = journals.get(session);
    if (!journal) return;
    const tickets = recoveryTickets.get(session);
    mayHaveExecuted.delete(session);
    recoveryTickets.set(session, []);
    try {
      persistCoordinator(session);
    } catch (error) {
      mayHaveExecuted.add(session);
      if (tickets) recoveryTickets.set(session, tickets);
      else recoveryTickets.delete(session);
      throw error;
    }
    journal.discardTickets(tickets ?? []);
  }

  function reconcileRecoveredCoordinator(session: string): void {
    if (!receiptRecovery.has(session)) return;
    const journal = journals.get(session);
    const tickets = recoveryTickets.get(session);
    if (!journal || !tickets || !journal.ticketsSettled(tickets)) return;
    // The predecessor's lease is gone and every admitted executor's start
    // gate is closed or its transport has independently settled. Historical
    // interrupted tasks remain failed; no operation is replayed.
    publishCleanCheckpoint(session);
    quarantined.delete(session);
    receiptRecovery.delete(session);
  }

  const formatAgentDisplayName = (session: PinnedSessionRecord): string =>
    `${session.role} (${session.provider}/${session.model})`;

  const enqueueWorkerTurn = async <T>(
    workerSession: string,
    operation: () => Promise<T>
  ): Promise<T> => {
    const previous = workerTurnTails.get(workerSession) ?? Promise.resolve();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    workerTurnTails.set(workerSession, gate);
    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      if (workerTurnTails.get(workerSession) === gate) {
        workerTurnTails.delete(workerSession);
      }
      release();
    }
  };

  const notifyWaiters = (taskId: string): void => {
    const set = waiters.get(taskId);
    if (!set) return;
    waiters.delete(taskId);
    for (const wake of set) wake();
  };

  const appendEvent = (
    task: XacpxTaskRecord,
    event: Omit<XacpxTaskEventRecord, "seq" | "at">
  ): void => {
    const at = new Date().toISOString();
    task.eventSeq += 1;
    task.updatedAt = at;
    task.events.push({
      seq: task.eventSeq,
      at,
      ...event
    });
    persistCoordinator(task.coordinatorSession, false);
    notifyWaiters(task.taskId);
  };

  const finishDelegatedTurn = async (
    task: XacpxTaskRecord,
    execution: DelegatedExecution,
    outcome: DelegatedTurnOutcome
  ): Promise<void> => {
    execution.isFinishing = true;
    let message: string | undefined;
    try {
      if (execution.cancellation) {
        const failure = await execution.cancellation;
        if (failure) throw failure.error;
      } else if (task.ephemeralWorkerSession || "error" in outcome) {
        // A failed persistent worker is never eligible for delegation reuse.
        // Retire it now instead of retaining a dead or quota-blocked executor.
        await manager.closeSession(task.workerSession);
      }

      if ("result" in outcome) {
        task.status = "completed";
        task.resultText = outcome.result.outputText;
        task.summary = `${task.role} completed (${outcome.result.session.provider}/${outcome.result.session.model})`;
      } else if (outcome.error instanceof AcpSessionCleanupFailure) {
        throw outcome.error;
      } else if (execution.controller.signal.aborted) {
        task.status = "cancelled";
        if (task.cancelRequestedAt) {
          task.cancelCompletedAt = new Date().toISOString();
        }
        task.summary = "Delegated task cancelled";
      } else {
        task.status = "failed";
        message = errorMessage(outcome.error);
        // Partial provider output stays in the owner-scoped task result.
        task.resultText =
          outcome.error instanceof AcpTurnFailure && outcome.error.partialOutput.trim()
            ? `${outcome.error.partialOutput}\n\n[Incomplete: ${message}]`
            : message;
        task.summary = `Delegated ${task.role} task failed: ${message}`;
      }
    } catch (error) {
      task.status = "failed";
      if ("result" in outcome) task.resultText = outcome.result.outputText;
      task.summary = "Delegated session cleanup failed";
      message = errorMessage(error);
    }
    appendEvent(task, {
      type: "status_changed",
      status: task.status,
      summary: task.summary,
      ...(message && { message })
    });
  };

  const activeChildCount = (coordinatorSession: string): number => {
    let count = 0;
    for (const task of tasks.values()) {
      if (
        task.coordinatorSession === coordinatorSession &&
        ACTIVE_STATUSES.has(task.status)
      ) {
        count += 1;
      }
    }
    return count;
  };

  const beginWorkerOperation = (
    workerSession: string,
    coordinatorSession: string
  ) => {
    if (closing || closingCoordinators.has(coordinatorSession) || quarantined.has(coordinatorSession) || persistenceFailures.has(coordinatorSession) || manager.hasUncertainCoordinatorCleanup(coordinatorSession))
      throw new OrchestrationRpcError("ORCHESTRATION_RECOVERY_REQUIRED", "XACPX coordinator has unresolved prior work or is shutting down.");
    if (journals.has(coordinatorSession)) {
      mayHaveExecuted.add(coordinatorSession);
      persistCoordinator(coordinatorSession);
    }
    workerToCoordinator.set(workerSession, coordinatorSession);
    const completion = Promise.withResolvers<void>();
    const operations = workerOperations.get(workerSession) ?? new Set<Promise<void>>();
    operations.add(completion.promise);
    workerOperations.set(workerSession, operations);
    return () => {
      operations.delete(completion.promise);
      if (operations.size === 0) workerOperations.delete(workerSession);
      try {
        // A fully closed ephemeral or failed executor no longer needs to
        // leave the coordinator dirty until the next Router shutdown.
        checkpointSettledCoordinator(coordinatorSession);
      } finally {
        completion.resolve();
      }
    };
  };

  const resolveBoundWorkspaceRoot = (
    coordinatorSession: string
  ): string | null => {
    const coord = coordinators.get(coordinatorSession);
    if (coord?.workspaceRoot) return coord.workspaceRoot;
    return globalWorkspaceRoot;
  };

  const listCoordinatorWorkers = (
    coordinatorSession: string
  ): PinnedSessionRecord[] =>
    manager
      .listPinnedSessions()
      .filter(
        (session) =>
          session.parentSessionId !== null &&
          sameXacpxCoordinatorSession(
            session.parentSessionId,
            coordinatorSession
          )
      );

  const peerController = new PeerDelegationController({
    listCoordinatorWorkers,
    isKnownWorkerOfCoordinator: (workerSession, coordinatorSession) => {
      const recordedOwner = workerToCoordinator.get(workerSession);
      if (
        recordedOwner !== undefined &&
        sameXacpxCoordinatorSession(recordedOwner, coordinatorSession)
      ) {
        return true;
      }
      return listCoordinatorWorkers(coordinatorSession).some(
        (session) => session.sessionId === workerSession
      );
    },
    resolveBoundWorkspaceRoot,
    formatAgentDisplayName,
    beginWorkerOperation,
    enqueueWorkerTurn,
    promptWorkerSession: (workerSession, promptText) =>
      manager.promptSession(workerSession, promptText, environment),
    createInvalidRequestError: (message) =>
      new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", message),
    recordChanged: (session) => persistCoordinator(session)
  });

  function resolveRequestCoordinator(method: string, parameters: Record<string, unknown>): string | null {
    const explicitSession = orchestrationCoordinatorSession(method, parameters);
    const requestId = orchestrationPeerRequestId(method, parameters);
    return explicitSession ??
      (requestId ? peerController.coordinatorForRequest(requestId) ?? null : null);
  }

  const handleMethod = async (
    method: string,
    parameters: Record<string, unknown>
  ): Promise<unknown> => {
    if (
      options.discoveryOnly &&
      ![
        "coordinator.register_external",
        "coordinator.close",
        "coordinator.unregister_external",
        "task.list",
        "task.get",
        "agent.list"
      ].includes(method) &&
      !DISCOVERY_ALLOWED_PEER_RPC_METHODS.has(method)
    ) {
      throw new OrchestrationRpcError(
        "ORCHESTRATION_INVALID_REQUEST",
        "The XACPX discovery coordinator cannot execute agent operations."
      );
    }
    if (closing)
      throw new OrchestrationRpcError("ORCHESTRATION_UNAVAILABLE", "XACPX worker is shutting down.");
    const coordinatorSession = resolveRequestCoordinator(method, parameters);
    if (journalRoot && method !== "coordinator.register_external" &&
        (!coordinatorSession || !journals.has(coordinatorSession)))
      throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Managed XACPX coordinator is not registered.");
    if (coordinatorSession && !isReadOnlyXacpxRpc(method) &&
        !closingCoordinators.has(coordinatorSession))
      reconcileRecoveredCoordinator(coordinatorSession);
    if (coordinatorSession && !isReadOnlyXacpxRpc(method) &&
        (closingCoordinators.has(coordinatorSession) || (method !== "coordinator.register_external" &&
        (quarantined.has(coordinatorSession) || persistenceFailures.has(coordinatorSession) || manager.hasUncertainCoordinatorCleanup(coordinatorSession))))) {
      throw new OrchestrationRpcError("ORCHESTRATION_RECOVERY_REQUIRED",
        "XACPX coordinator history was recovered, but prior execution or cleanup is uncertain. New work is blocked until reconciliation.");
    }
    if (PEER_RPC_METHODS.has(method)) {
      return peerController.handleMethod(method, parameters);
    }
    switch (method) {
      case "coordinator.register_external": {
        if (!coordinatorSession) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession is required"
          );
        }
        const rawWorkspace = nonEmptyString(parameters.workspace) ?? undefined;
        let workspaceRoot: string | undefined;
        if (rawWorkspace && path.isAbsolute(rawWorkspace)) {
          workspaceRoot = validateDelegatedWorkspace(
            rawWorkspace,
            globalWorkspaceRoot
          );
        } else if (globalWorkspaceRoot) {
          workspaceRoot = validateDelegatedWorkspace(globalWorkspaceRoot);
        }
        const now = new Date().toISOString();
        const existing = coordinators.get(coordinatorSession);
        if (existing && (
          (workspaceRoot !== undefined && existing.workspaceRoot !== workspaceRoot) ||
          (rawWorkspace !== undefined && existing.workspaceRoot === undefined && existing.workspace !== rawWorkspace) ||
          (rawWorkspace !== undefined && workspaceRoot === undefined && existing.workspaceRoot !== undefined)
        )) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "XACPX coordinator is already bound to a different workspace."
          );
        }
        let record: RegisteredCoordinator = existing
          ? {
              ...existing,
              ...(rawWorkspace && { workspace: rawWorkspace }),
              ...(workspaceRoot && { workspaceRoot }),
              updatedAt: now
            }
          : {
              coordinatorSession,
              ...(rawWorkspace && { workspace: rawWorkspace }),
              ...(workspaceRoot && { workspaceRoot }),
              createdAt: now,
              updatedAt: now
            };
        if (journalRoot && !journals.has(coordinatorSession)) {
          if (!workspaceRoot)
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Managed XACPX coordinator requires a physical workspace.");
          const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, workspaceRoot);
          try {
            const previous = journal.previous;
            if (previous) {
              record = { ...record, createdAt: previous.createdAt };
              if (previous.tasks.some((task) => tasks.has(task.taskId)) ||
                  previous.groups.some((group) => groups.has(group.groupId)))
                throw new Error("Conflicting recovered XACPX record identity.");
              peerController.assertCanRestore(previous.peers);
              // A nonterminal record is independent evidence that execution
              // may have started. Never trust an inconsistent clean marker.
              if (previous.mayHaveExecuted ||
                  previous.tasks.some((task) => !isTerminal(task.status)) ||
                  previous.peers.some((peer) => peer.status === "running")) {
                mayHaveExecuted.add(coordinatorSession);
                quarantined.add(coordinatorSession);
                if (previous.mayHaveExecuted && previous.recoveryTickets !== undefined) {
                  recoveryTickets.set(coordinatorSession, previous.recoveryTickets);
                  receiptRecovery.add(coordinatorSession);
                }
              } else {
                recoveryTickets.set(coordinatorSession, []);
              }
              for (const task of previous.tasks) {
                if (!isTerminal(task.status)) {
                  task.status = "failed";
                  task.summary = "Previous Router generation lost; task outcome is uncertain and was not replayed.";
                  task.updatedAt = now;
                  task.eventSeq += 1;
                  task.events.push({ seq: task.eventSeq, at: now, type: "status_changed", status: "failed", summary: task.summary });
                }
                tasks.set(task.taskId, task);
              }
              for (const group of previous.groups) {
                groups.set(group.groupId, group);
              }
              peerController.restore(previous.peers.map((peer) =>
                peer.status === "running"
                  ? { ...peer, status: "failed", error: "Previous Router generation lost; peer outcome is uncertain.", updatedAt: now, completedAt: now }
                  : peer.status === "needs_confirmation"
                    ? { ...peer, status: "cancelled", updatedAt: now, cancelledAt: now }
                    : peer
              ));
            }
            if (!previous) recoveryTickets.set(coordinatorSession, []);
            journals.set(coordinatorSession, journal);
            coordinators.set(coordinatorSession, record);
            persistCoordinator(coordinatorSession);
            reconcileRecoveredCoordinator(coordinatorSession);
            manager.registerCoordinatorRecovery(coordinatorSession, () => journal.createTicket((id) => {
              const tickets = recoveryTickets.get(coordinatorSession);
              if (!tickets || !mayHaveExecuted.has(coordinatorSession))
                throw new Error("Executor launch has no durable coordinator admission.");
              tickets.push(id);
              persistCoordinator(coordinatorSession);
            }));
          } catch (error) {
            journals.delete(coordinatorSession);
            coordinators.delete(coordinatorSession);
            for (const [id, task] of tasks) if (task.coordinatorSession === coordinatorSession) tasks.delete(id);
            for (const [id, group] of groups) if (group.coordinatorSession === coordinatorSession) groups.delete(id);
            peerController.forget(coordinatorSession);
            quarantined.delete(coordinatorSession);
            mayHaveExecuted.delete(coordinatorSession);
            recoveryTickets.delete(coordinatorSession);
            receiptRecovery.delete(coordinatorSession);
            manager.unregisterCoordinatorRecovery(coordinatorSession);
            persistenceFailures.delete(coordinatorSession);
            journal.close();
            throw error;
          }
        } else {
          coordinators.set(coordinatorSession, record);
        }
        return {
          coordinatorSession: record.coordinatorSession,
          ...(record.workspace && { workspace: record.workspace }),
          createdAt: record.createdAt,
          updatedAt: record.updatedAt
        };
      }

      case "coordinator.close":
      case "coordinator.unregister_external": {
        if (!coordinatorSession) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession is required"
          );
        }
        if (
          workerOperations.keys().some(
            (worker) => workerToCoordinator.get(worker) === coordinatorSession
          )
        ) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_COORDINATOR_BUSY",
            "Wait for the coordinator's active work to finish before closing it."
          );
        }
        if (journals.has(coordinatorSession)) {
          closingCoordinators.add(coordinatorSession);
          try {
            await settleCoordinator(coordinatorSession);
            persistCoordinator(coordinatorSession);
            if (mayHaveExecuted.has(coordinatorSession)) {
              quarantined.add(coordinatorSession);
              throw new OrchestrationRpcError("ORCHESTRATION_RECOVERY_REQUIRED", "XACPX coordinator cleanup could not be verified.");
            }
            journals.get(coordinatorSession)?.close();
            journals.delete(coordinatorSession);
            manager.unregisterCoordinatorRecovery(coordinatorSession);
            recoveryTickets.delete(coordinatorSession);
            receiptRecovery.delete(coordinatorSession);
          } finally {
            closingCoordinators.delete(coordinatorSession);
          }
          for (const [id, task] of tasks) if (task.coordinatorSession === coordinatorSession) tasks.delete(id);
          for (const [id, group] of groups) if (group.coordinatorSession === coordinatorSession) groups.delete(id);
          for (const [id, task] of latestTaskByWorker) if (task.coordinatorSession === coordinatorSession) latestTaskByWorker.delete(id);
          peerController.forget(coordinatorSession);
          mayHaveExecuted.delete(coordinatorSession);
        }
        const existed = coordinators.delete(coordinatorSession);
        return {
          coordinatorSession,
          closed: existed
        };
      }

      case "group.new": {
        const title = nonEmptyString(parameters.title) ?? "Delegated batch";
        if (!coordinatorSession) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession is required"
          );
        }
        const now = new Date().toISOString();
        const group: OrchestrationGroupRecord = {
          groupId: `grp-${randomUUID().slice(0, 8)}`,
          coordinatorSession,
          title,
          createdAt: now,
          updatedAt: now
        };
        groups.set(group.groupId, group);
        persistCoordinator(coordinatorSession);
        return group;
      }

      case "delegate.request": {
        const sourceHandle = coordinatorSession;
        const targetAgent = nonEmptyString(parameters.targetAgent);
        const taskPrompt = nonEmptyString(parameters.task);
        const requestedRole =
          nonEmptyString(parameters.role) ?? targetAgent ?? null;
        // A refused delegation is a child launch attempt that was rejected
        // here, before the session manager ever saw it.
        const refuse = (
          reason: AgentLaunchRejection,
          message: string
        ): OrchestrationRpcError => {
          for (const stage of ["attempted", "rejected"] as const) {
            recordAgentLaunchStage({
              kind: "child",
              stage,
              role: requestedRole,
              ...(stage === "rejected" && { reason })
            });
          }
          return new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            message
          );
        };
        if (!sourceHandle || !targetAgent || !taskPrompt || !requestedRole) {
          throw refuse(
            "invalid_request",
            "sourceHandle, targetAgent, and task are required"
          );
        }
        let validatedRole: string;
        try {
          validatedRole = validateDelegatedRole(requestedRole);
        } catch (error) {
          throw refuse("invalid_role", errorMessage(error));
        }

        const boundWorkspaceRoot =
          resolveBoundWorkspaceRoot(coordinatorSession);
        const requestedCwd =
          nonEmptyString(parameters.cwd) ?? boundWorkspaceRoot ?? "";
        let validatedCwd: string;
        try {
          validatedCwd = validateDelegatedWorkspace(
            requestedCwd,
            boundWorkspaceRoot
          );
        } catch (error) {
          throw refuse("workspace_denied", errorMessage(error));
        }

        const groupId = nonEmptyString(parameters.groupId) ?? undefined;
        if (groupId) {
          const group = groups.get(groupId);
          if (!group || group.coordinatorSession !== coordinatorSession) {
            throw refuse(
              "unknown_group",
              `Unknown or unauthorized group '${groupId}'`
            );
          }
        }

        if (activeChildCount(coordinatorSession) >= maxConcurrent) {
          throw refuse(
            "concurrency_limit",
            `Concurrency limit reached (${maxConcurrent} active delegated children for coordinator session)`
          );
        }

        const taskId = `task-${randomUUID().slice(0, 12)}`;
        const isParallel = parameters.parallel === true;
        // Reuse only a successfully completed, idle, persistent worker with
        // the same exact coordinator, role, agent and physical working directory.
        // Reserve it synchronously below, before dispatching any asynchronous work.
        const reusableWorker = isParallel
          ? undefined
          : latestTaskByWorker.values().find(
              (previous) =>
                previous.coordinatorSession === coordinatorSession &&
                previous.role === validatedRole &&
                previous.targetAgent === targetAgent &&
                previous.cwd === validatedCwd &&
                previous.status === "completed" &&
                !previous.ephemeralWorkerSession &&
                !workerOperations.has(previous.workerSession) &&
                manager.getPinnedSession(previous.workerSession)?.parentSessionId ===
                  coordinatorSession &&
                manager.canReuseIdleSession(previous.workerSession)
            );
        const workerSession =
          reusableWorker?.workerSession ??
          `child-${validatedRole}-${randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        const workspaceLabel =
          coordinators.get(coordinatorSession)?.workspace ??
          path.basename(validatedCwd);

        const taskRecord: XacpxTaskRecord = {
          taskId,
          sourceHandle,
          sourceKind: "coordinator",
          coordinatorSession,
          workerSession,
          workspace: workspaceLabel,
          cwd: validatedCwd,
          targetAgent,
          role: validatedRole,
          task: taskPrompt,
          status: "running",
          summary: `Delegated ${validatedRole} task running`,
          resultText: "",
          createdAt: now,
          updatedAt: now,
          ...(groupId && { groupId }),
          ...(isParallel && { ephemeralWorkerSession: true }),
          eventSeq: 1,
          events: [
            {
              seq: 1,
              at: now,
              type: "created",
              status: "running",
              summary: `Delegated ${validatedRole} task started`
            }
          ]
        };

        const systemPrompt = renderRoleSystemPrompt(
          validatedRole,
          repositoryRoot
        );
        const controller = new AbortController();
        const finishOperation = beginWorkerOperation(
          workerSession,
          coordinatorSession
        );
        const completion = Promise.withResolvers<void>();
        const execution: DelegatedExecution = {
          controller,
          finished: completion.promise,
          isFinishing: false
        };
        tasks.set(taskId, taskRecord);
        latestTaskByWorker.set(workerSession, taskRecord);
        executions.set(taskId, execution);
        try {
          persistCoordinator(coordinatorSession);
        } catch (error) {
          tasks.delete(taskId);
          if (reusableWorker) {
            latestTaskByWorker.set(workerSession, reusableWorker);
          } else {
            latestTaskByWorker.delete(workerSession);
          }
          executions.delete(taskId);
          finishOperation();
          completion.resolve();
          throw error;
        }

        void enqueueWorkerTurn(workerSession, () =>
          manager
            .executeTurn(
              {
                sessionId: workerSession,
                role: validatedRole,
                cwd: validatedCwd,
                systemPrompt,
                promptOrTask: taskPrompt,
                parentSessionId: coordinatorSession,
                ...(boundWorkspaceRoot && {
                  authorizedWorkspaceRoot: boundWorkspaceRoot
                })
              },
              environment,
              controller.signal
            )
            .then(
              (result) => finishDelegatedTurn(taskRecord, execution, { result }),
              (error: unknown) =>
                finishDelegatedTurn(taskRecord, execution, { error })
            )
        ).finally(() => {
          executions.delete(taskId);
          finishOperation();
          completion.resolve();
        });

        return {
          taskId,
          status: "running",
          workerSession
        };
      }

      case "task.get": {
        const taskId = nonEmptyString(parameters.taskId);
        if (!coordinatorSession || !taskId) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession and taskId are required"
          );
        }
        const task = tasks.get(taskId);
        if (!task || task.coordinatorSession !== coordinatorSession) {
          return null;
        }
        return task;
      }

      case "task.list": {
        const filter = isRecord(parameters.filter)
          ? parameters.filter
          : parameters;
        if (!coordinatorSession) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession filter is required"
          );
        }
        const statusFilter = nonEmptyString(filter.status);
        const sort = filter.sort === "createdAt" ? "createdAt" : "updatedAt";
        const order = filter.order === "asc" ? 1 : -1;
        return [...tasks.values()]
          .filter(
            (task) =>
              task.coordinatorSession === coordinatorSession &&
              (!statusFilter || task.status === statusFilter)
          )
          .sort((a, b) => a[sort].localeCompare(b[sort]) * order);
      }

      case "task.watch": {
        const taskId = nonEmptyString(parameters.taskId);
        if (!coordinatorSession || !taskId) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession and taskId are required"
          );
        }
        const task = tasks.get(taskId);
        if (!task || task.coordinatorSession !== coordinatorSession) {
          return {
            status: "not_found",
            task: null,
            events: [],
            nextAfterSeq: 0
          };
        }
        const afterSeq =
          typeof parameters.afterSeq === "number" &&
          Number.isFinite(parameters.afterSeq) &&
          parameters.afterSeq >= 0
            ? Math.floor(parameters.afterSeq)
            : 0;
        const mode =
          parameters.mode === "next_event"
            ? "next_event"
            : "until_attention_or_terminal";
        const rawTimeout =
          typeof parameters.timeoutMs === "number" &&
          Number.isFinite(parameters.timeoutMs)
            ? Math.floor(parameters.timeoutMs)
            : DEFAULT_WATCH_TIMEOUT_MS;
        const timeoutMs = Math.min(
          Math.max(rawTimeout, 0),
          MAX_WATCH_TIMEOUT_MS
        );

        const evaluate = () => {
          const unseen = task.events.filter((event) => event.seq > afterSeq);
          if (isTerminal(task.status)) {
            return {
              status: "terminal" as const,
              task,
              events: unseen,
              nextAfterSeq: task.eventSeq
            };
          }
          if (mode === "next_event" && unseen.length > 0) {
            return {
              status: "event" as const,
              task,
              events: unseen,
              nextAfterSeq: task.eventSeq
            };
          }
          return null;
        };

        const immediate = evaluate();
        if (immediate) return immediate;
        if (timeoutMs === 0) {
          return {
            status: "timeout",
            task,
            events: [],
            nextAfterSeq: task.eventSeq
          };
        }

        const deadline = Date.now() + timeoutMs;
        while (!closing && Date.now() < deadline) {
          const ready = evaluate();
          if (ready) return ready;
          const remaining = Math.max(0, deadline - Date.now());
          if (remaining === 0) break;
          await new Promise<void>((resolve) => {
            const set = waiters.get(taskId) ?? new Set<() => void>();
            const wake = () => {
              clearTimeout(timer);
              set.delete(wake);
              resolve();
            };
            const timer = setTimeout(wake, remaining);
            timer.unref();
            set.add(wake);
            waiters.set(taskId, set);
          });
        }
        return (
          evaluate() ?? {
            status: "timeout",
            task,
            events: task.events.filter((event) => event.seq > afterSeq),
            nextAfterSeq: task.eventSeq
          }
        );
      }

      case "task.approve": {
        const taskId = nonEmptyString(parameters.taskId);
        if (!coordinatorSession || !taskId) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession and taskId are required"
          );
        }
        const task = tasks.get(taskId);
        if (!task || task.coordinatorSession !== coordinatorSession) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            `Task '${taskId}' not found for coordinator session`
          );
        }
        return task;
      }

      case "task.cancel": {
        const taskId = nonEmptyString(parameters.taskId);
        if (!coordinatorSession || !taskId) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession and taskId are required"
          );
        }
        const task = tasks.get(taskId);
        if (!task || task.coordinatorSession !== coordinatorSession) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            `Task '${taskId}' not found for coordinator session`
          );
        }
        const execution = executions.get(taskId);
        if (!execution) return task;
        if (!execution.isFinishing && !execution.cancellation) {
          task.cancelRequestedAt = new Date().toISOString();
          task.summary = "Delegated task cancellation requested";
          const cleanup = Promise.withResolvers<{ error: unknown } | undefined>();
          execution.cancellation = cleanup.promise;
          appendEvent(task, {
            type: "cancel_requested",
            status: task.status,
            summary: task.summary
          });
          execution.controller.abort();
          void manager.closeSession(task.workerSession).then(
            () => cleanup.resolve(undefined),
            (error: unknown) => cleanup.resolve({ error })
          );
        }
        await execution.finished;
        return task;
      }

      case "agent.list": {
        if (!coordinatorSession) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession is required"
          );
        }
        const owned = listCoordinatorWorkers(coordinatorSession);
        return owned.map((session) => ({
          address: { nodeId: "autodev-local", endpointId: session.sessionId },
          handle: session.sessionId,
          node: "autodev-local",
          agent: session.role,
          workspace: path.basename(session.cwd),
          displayName: formatAgentDisplayName(session),
          sessionAlias: session.sessionId,
          state: workerOperations.has(session.sessionId) ? "running" : "idle",
          activity: {
            status: workerOperations.has(session.sessionId) ? "working" : "idle"
          },
          capabilities: {
            receive: true,
            steer: false,
            queue: true,
            interrupt: true,
            conversation: true,
            completion: true
          },
          endpointKind: "worker" as const
        }));
      }

      case "agent.send": {
        const content =
          nonEmptyString(parameters.message) ??
          nonEmptyString(parameters.content);
        if (!coordinatorSession || !content) {
          throw new OrchestrationRpcError(
            "ORCHESTRATION_INVALID_REQUEST",
            "coordinatorSession and message are required"
          );
        }
        const targetHandle = nonEmptyString(parameters.to);
        const selector = isRecord(parameters.selector)
          ? parameters.selector
          : null;
        const owned = listCoordinatorWorkers(coordinatorSession);
        const target = targetHandle
          ? owned.find((session) => session.sessionId === targetHandle)
          : selector
            ? owned.find((session) => {
                const isAgentMatch =
                  !selector.agent || session.role === selector.agent;
                const isWsMatch =
                  !selector.workspace ||
                  path.basename(session.cwd) === selector.workspace ||
                  session.cwd === selector.workspace;
                return isAgentMatch && isWsMatch;
              })
            : undefined;

        if (!target) {
          const foreign =
            targetHandle && workerToCoordinator.has(targetHandle)
              ? "DELIVERY_DENIED"
              : "TARGET_NOT_FOUND";
          throw new OrchestrationRpcError(
            foreign,
            foreign === "DELIVERY_DENIED"
              ? `Cross-session agent messaging denied for '${targetHandle}'`
              : "Target child agent session not found in coordinator scope"
          );
        }

        const messageId = `msg-${randomUUID().slice(0, 10)}`;
        const mode = nonEmptyString(parameters.mode) ?? "queue";
        const shouldInterrupt =
          mode === "interrupt" && workerOperations.has(target.sessionId);
        const finishOperation = beginWorkerOperation(
          target.sessionId,
          coordinatorSession
        );
        let result: Awaited<ReturnType<XacpxSessionManager["promptSession"]>>;
        try {
          if (shouldInterrupt) {
            await manager.cancelSession(target.sessionId).catch(() => undefined);
          }
          result = await enqueueWorkerTurn(target.sessionId, () =>
            manager.promptSession(target.sessionId, content, environment)
          );
        } finally {
          finishOperation();
        }
        // A reused worker has multiple historical tasks. A follow-up belongs
        // only to its latest task, not to every task previously run on it.
        const task = latestTaskByWorker.get(target.sessionId);
        if (task) {
          task.resultText = result.outputText;
          task.summary = `Follow-up completed (${result.session.provider}/${result.session.model})`;
          appendEvent(task, {
            type: "progress",
            status: task.status,
            summary: task.summary
          });
        }
        return {
          messageId,
          status: "injected",
          modeUsed: "prompt",
          route: "local",
          targetState: "idle",
          resultText: result.outputText
        };
      }

      default: {
        throw new OrchestrationRpcError(
          "ORCHESTRATION_INVALID_REQUEST",
          `Unsupported XACPX orchestration RPC method: ${method}`
        );
      }
    }
  };

  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  if (existsSync(socketPath)) {
    rmSync(socketPath, { force: true });
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    // A client or ingress proxy that closes or resets mid-reply emits
    // EPIPE/ECONNRESET on the accepted socket; absorb it so a dying peer
    // cannot crash the orchestration IPC server.
    socket.on("error", () => undefined);
    socket.once("close", () => {
      sockets.delete(socket);
    });
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        if (!line) continue;
        let requestCoordinator: string | null = null;
        const operation = (async () => {
          let requestId = "unknown";
          try {
            const parsed: unknown = JSON.parse(line);
            if (
              !isRecord(parsed) ||
              typeof parsed.id !== "string" ||
              typeof parsed.method !== "string"
            ) {
              throw new OrchestrationRpcError(
                "ORCHESTRATION_INVALID_REQUEST",
                "Invalid orchestration RPC request envelope"
              );
            }
            const request: RpcRequest = {
              id: parsed.id,
              method: parsed.method,
              params: isRecord(parsed.params) ? parsed.params : {}
            };
            requestId = request.id;
            requestCoordinator = resolveRequestCoordinator(request.method, request.params);
            const result = await handleMethod(request.method, request.params);
            const response: RpcSuccess = { id: request.id, ok: true, result };
            if (!socket.destroyed && !socket.writableEnded && socket.writable) {
              socket.write(`${JSON.stringify(response)}\n`);
            }
          } catch (error) {
            const code =
              error instanceof OrchestrationRpcError
                ? error.code
                : "ORCHESTRATION_INTERNAL_ERROR";
            const response: RpcError = {
              id: requestId,
              ok: false,
              error: { code, message: errorMessage(error) }
            };
            if (!socket.destroyed && !socket.writableEnded && socket.writable) {
              socket.write(`${JSON.stringify(response)}\n`);
            }
          }
        })();
        activeRpcRequests.set(operation, requestCoordinator);
        void operation.then(
          () => activeRpcRequests.delete(operation),
          () => activeRpcRequests.delete(operation)
        );
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      server.on("error", ignoreOrchestrationServerError);
      try {
        chmodSync(socketPath, 0o600);
      } catch {
        /*
        ignore chmod failure on platforms that disallow socket chmod
        */
      }
      resolve();
    });
  });

  function checkpointSettledCoordinator(session: string): void {
    if (!journals.has(session) || quarantined.has(session) ||
        persistenceFailures.has(session) || manager.hasUncertainCoordinatorCleanup(session) ||
        listCoordinatorWorkers(session).length > 0 ||
        workerOperations.keys().some((worker) => workerToCoordinator.get(worker) === session) ||
        tasks.values().some((task) => task.coordinatorSession === session && !isTerminal(task.status)) ||
        peerController.snapshot(session).some((peer) => peer.status === "running"))
      return;
    // Only the live owner can certify settlement. An imported dirty journal
    // stays quarantined even when all its historical tasks are terminal.
    // Pending approvals cannot survive the loss of their target transports.
    try {
      peerController.cancelPendingForCoordinator(session);
      publishCleanCheckpoint(session);
    } catch {
      mayHaveExecuted.add(session);
      persistenceFailures.add(session);
    }
  }

  async function settleCoordinator(session: string): Promise<void> {
    const results = await Promise.allSettled(listCoordinatorWorkers(session)
      .map((worker) => manager.closeSession(worker.sessionId)));
    if (results.some((result) => result.status === "rejected")) {
      quarantined.add(session);
      return;
    }
    checkpointSettledCoordinator(session);
  }

  function operatorRecovery(request: XacpxOperatorRecoveryRequest): unknown {
    const session = request.coordinatorSession;
    const journal = journals.get(session);
    const coordinator = coordinators.get(session);
    if (!journal || coordinator?.workspaceRoot !== validateDelegatedWorkspace(request.workspace))
      throw new Error("No matching live coordinator journal owner for the requested workspace.");
    if (closing || closingCoordinators.has(session))
      throw new Error("Coordinator is shutting down; retry inspection after ownership settles.");
    const snapshot = journal.readCurrent();
    if (!snapshot) throw new Error("No coordinator checkpoint.");
    const report = inspectCoordinatorCheckpoint(snapshot);
    if (request.action === "inspect") {
      const tickets = snapshot.recoveryTickets;
      const settledTickets = tickets?.filter((id) => journal.ticketsSettled([id])).length ?? null;
      const recoveryReason = persistenceFailures.has(session) ? "checkpoint_unavailable"
        : manager.hasUncertainCoordinatorCleanup(session) ? "cleanup_uncertain"
        : receiptRecovery.has(session) ? "awaiting_executor_receipts"
        : quarantined.has(session) ? "legacy_or_unverifiable_checkpoint"
        : snapshot.mayHaveExecuted ? "active_or_persistent_executor"
        : "none";
      return { ...report, liveOwner: true, quarantined: quarantined.has(session),
        recoveryReason, settledTickets };
    }
    // Unlike offline reconciliation, the owner already holds the lease.
    // Only a recovered legacy quarantine with no live operations is eligible;
    // never attest away current-generation uncertainty or pending receipts.
    if (!quarantined.has(session) || receiptRecovery.has(session) ||
        persistenceFailures.has(session) || manager.hasUncertainCoordinatorCleanup(session) ||
        listCoordinatorWorkers(session).length > 0 ||
        workerOperations.keys().some((worker) => workerToCoordinator.get(worker) === session) ||
        tasks.values().some((task) => task.coordinatorSession === session && !isTerminal(task.status)) ||
        peerController.snapshot(session).some((peer) => peer.status === "running"))
      throw new Error("Live coordinator is not an idle, recovered legacy quarantine.");
    reconcileLegacyCoordinatorCheckpoint(journal, snapshot, request.checkpointDigest, request.evidence);
    mayHaveExecuted.delete(session);
    recoveryTickets.set(session, []);
    quarantined.delete(session);
    return { reconciled: true, coordinatorSession: session };
  }

  let closePromise: Promise<void> | undefined;
  const close = async (): Promise<void> => {
    closing = true;
    peerController.close();
    for (const execution of executions.values()) {
      execution.controller.abort();
    }
    for (const taskId of waiters.keys()) {
      notifyWaiters(taskId);
    }
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // Drain and checkpoint each coordinator independently. A stalled
    // operation in one scope must not prevent another scope from publishing
    // verified cleanup before the supervisor's shutdown deadline.
    if (journalRoot) {
      await Promise.allSettled(Array.from(journals, async ([session, journal]) => {
        try {
          await Promise.allSettled(
            activeRpcRequests.entries().filter(([, owner]) => owner === session)
              .map(([operation]) => operation)
          );
          if (journals.get(session) !== journal) return; // explicit close already settled it
          await peerController.settleExecutions(session);
          await Promise.allSettled(
            workerOperations.entries().filter(([worker]) => workerToCoordinator.get(worker) === session)
              .flatMap(([, operations]) => operations)
          );
          await settleCoordinator(session);
          persistCoordinator(session, false);
        } finally {
          manager.unregisterCoordinatorRecovery(session);
          journal.close();
        }
      }));
      journals.clear();
    }
    server.off("error", ignoreOrchestrationServerError);
    rmSync(socketPath, { force: true });
  };
  return {
    socketPath,
    server,
    operatorRecovery,
    close: () => (closePromise ??= close())
  };
}
