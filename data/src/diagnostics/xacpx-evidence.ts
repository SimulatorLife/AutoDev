/**
Read-only, bounded projection of authoritative XACPX coordinator checkpoints,
linked ChatGPT goals, and browser-observed native turns for session diagnostics.

Joins ONLY via:
1. Exact verified coordinator session handles (`chatgpt:...`, `local:...:<session>`),
2. Cryptographic `provenance.conversation === chatgptGoalConversationDigest(conversationKey)` on tasks/peers,
3. Exact task and peer request ids the session's own MCP call results named,
4. Transitive child worker session handles for nested delegations,
5. Exact `conversationDigest === chatgptGoalConversationDigest(conversationKey)` on retained goal records,
6. Exact `conversationKey` on content-free browser-observed turn history.

Never leaks task prompts, outputs, worker handles beyond safe session IDs,
secrets, or continuation tokens. Fails closed to empty on missing, symlinked,
world-readable, oversized, or malformed files.
*/
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
    CHATGPT_GOAL_DELIVERY_EVIDENCE,
    chatgptGoalConversationDigest,
    compareStrings,
    extractCoordinatorThreadId,
    isRecord,
    type NativeObservedTurn,
    type NativeObservedTurnsStatus,
    safeAutoDevelopmentSessionId,
    type SessionDelegatedTaskEvidence,
    type SessionLinkedGoalAttemptEvidence,
    type SessionLinkedGoalEvidence,
    sessionLinkedGoalLivenessSchema,
    type SessionLinkedGoalsStatus,
    type SessionLinkedGoalVerificationChecks,
    type SessionPeerRequestEvidence,
    TASK_FAILURE_KINDS,
    type TaskFailureKind
} from "@simulatorlife/autodev-core";

import { chatgptDigestFromNativeSessionId } from "./chatgpt-bindings.ts";

const MAX_COORDINATOR_DIRS = 512;
const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
const MAX_GOAL_FILES = 256;
const MAX_GOAL_FILE_BYTES = 512 * 1024;
const MAX_TURN_HISTORY_BYTES = 512 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const GOAL_FILE_PATTERN = /^[0-9a-f]{64}\.json$/u;

function readPrivateJsonFile(file: string, maxBytes: number): unknown {
    let descriptor: number;
    try {
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return null;
    }
    try {
        const stat = fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > maxBytes) {
            return null;
        }
        return JSON.parse(readFileSync(descriptor, "utf8")) as unknown;
    } catch {
        return null;
    } finally {
        closeSync(descriptor);
    }
}

function isPrivateDirectory(directory: string): boolean {
    try {
        const stat = lstatSync(directory);
        return stat.isDirectory() && (stat.mode & 0o077) === 0;
    } catch {
        return false;
    }
}

function safeWorkspaceLabel(workspace: unknown): string | null {
    if (typeof workspace !== "string" || !workspace.trim()) return null;
    const base = path.isAbsolute(workspace) ? path.basename(workspace) : workspace.trim();
    return base.length > 0 && base.length <= 128 ? base : null;
}

function safeIso(value: unknown): string | null {
    return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

function extractProvenance(raw: unknown): { readonly conversation: string | null; readonly goalId: string | null } {
    if (!isRecord(raw)) return { conversation: null, goalId: null };
    const conversation = typeof raw.conversation === "string" ? raw.conversation.trim().toLowerCase() : null;
    const goal = isRecord(raw.goal) ? raw.goal : null;
    const goalId = typeof goal?.id === "string" && UUID_PATTERN.test(goal.id) ? goal.id.toLowerCase() : null;
    return { conversation, goalId };
}

interface ParsedCheckpoint {
    readonly coordinatorSession: string;
    readonly workspaceLabel: string | null;
    readonly tasks: readonly (SessionDelegatedTaskEvidence & { readonly provenanceConversation: string | null })[];
    readonly peers: readonly (SessionPeerRequestEvidence & { readonly provenanceConversation: string | null })[];
}

function isTaskFailureKind(value: unknown): value is TaskFailureKind {
    return (TASK_FAILURE_KINDS as readonly unknown[]).includes(value);
}

function parseCheckpointTask(
    item: unknown,
    coordinatorSession: string,
    rootWorkspaceLabel: string | null
): (SessionDelegatedTaskEvidence & { readonly provenanceConversation: string | null }) | null {
    if (!isRecord(item) || typeof item.taskId !== "string" || !item.taskId.trim()) return null;
    const createdAt = safeIso(item.createdAt);
    const updatedAt = safeIso(item.updatedAt);
    if (!createdAt || !updatedAt) return null;
    const role = typeof item.role === "string" && item.role.trim() ? item.role.trim() : "unknown";
    const status = typeof item.status === "string" && item.status.trim() ? item.status.trim() : "unknown";
    const provenance = extractProvenance(item.provenance);
    const workerSession = safeAutoDevelopmentSessionId(item.workerSession ?? item.workerSessionId);
    return {
        taskId: item.taskId.trim(),
        coordinatorSession,
        groupId: typeof item.groupId === "string" && item.groupId.trim() ? item.groupId.trim() : null,
        role,
        agent: typeof item.agent === "string" && item.agent.trim() ? item.agent.trim() : null,
        status,
        workspace: safeWorkspaceLabel(item.workspace) ?? safeWorkspaceLabel(item.cwd) ?? rootWorkspaceLabel,
        workerSession,
        createdAt,
        updatedAt,
        goalId: provenance.goalId,
        ...(isRecord(item.provenance) && { provenanceRecorded: true }),
        ...(item.allocationUnavailable === true && { allocationUnavailable: true }),
        ...(item.allocationLimited === true && { allocationLimited: true }),
        ...(status === "failed" && isTaskFailureKind(item.failureKind) && { failureKind: item.failureKind }),
        provenanceConversation: provenance.conversation
    };
}

function parseCheckpointPeer(
    item: unknown,
    coordinatorSession: string
): (SessionPeerRequestEvidence & { readonly provenanceConversation: string | null }) | null {
    if (!isRecord(item) || typeof item.requestId !== "string" || !item.requestId.trim()) return null;
    const createdAt = safeIso(item.createdAt);
    const updatedAt = safeIso(item.updatedAt);
    if (!createdAt || !updatedAt) return null;
    const originator = isRecord(item.originator) && typeof item.originator.alias === "string" ? item.originator.alias.trim() : "unknown";
    const target = isRecord(item.target) && typeof item.target.alias === "string" ? item.target.alias.trim() : "unknown";
    const status = typeof item.status === "string" && item.status.trim() ? item.status.trim() : "unknown";
    const provenance = extractProvenance(item.provenance);
    const targetTransportSession = safeAutoDevelopmentSessionId(item.targetTransportSession);
    return {
        requestId: item.requestId.trim(),
        coordinatorSession,
        originatorAlias: originator,
        targetAlias: target,
        status,
        targetTransportSession,
        createdAt,
        updatedAt,
        goalId: provenance.goalId,
        provenanceConversation: provenance.conversation
    };
}

function parseCheckpoint(raw: unknown): ParsedCheckpoint | null {
    if (!isRecord(raw) || raw.version !== 1 || typeof raw.coordinatorSession !== "string" || !raw.coordinatorSession.trim()) {
        return null;
    }
    const coordinatorSession = raw.coordinatorSession.trim();
    const rootWorkspaceLabel = safeWorkspaceLabel(raw.workspaceRoot);
    const tasks: (SessionDelegatedTaskEvidence & { readonly provenanceConversation: string | null })[] = [];
    const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
    for (const item of rawTasks) {
        const parsed = parseCheckpointTask(item, coordinatorSession, rootWorkspaceLabel);
        if (parsed) tasks.push(parsed);
    }
    const peers: (SessionPeerRequestEvidence & { readonly provenanceConversation: string | null })[] = [];
    const rawPeers = Array.isArray(raw.peers) ? raw.peers : [];
    for (const item of rawPeers) {
        const parsed = parseCheckpointPeer(item, coordinatorSession);
        if (parsed) peers.push(parsed);
    }
    return { coordinatorSession, workspaceLabel: rootWorkspaceLabel, tasks, peers };
}

function readAllCoordinatorCheckpoints(codexHome: string): ParsedCheckpoint[] {
    const root = path.join(codexHome, "run", "xacpx-coordinators");
    if (!isPrivateDirectory(root)) return [];
    let entries: string[];
    try {
        entries = readdirSync(root).slice(0, MAX_COORDINATOR_DIRS);
    } catch {
        return [];
    }
    const checkpoints: ParsedCheckpoint[] = [];
    for (const entry of entries) {
        const directory = path.join(root, entry);
        if (!isPrivateDirectory(directory)) continue;
        const parsed = parseCheckpoint(readPrivateJsonFile(path.join(directory, "checkpoint.json"), MAX_CHECKPOINT_BYTES));
        if (parsed) checkpoints.push(parsed);
    }
    return checkpoints;
}

interface XacpxTraversalState {
    readonly expectedProvenanceConversation: string | null;
    /**
    Task and peer request ids the session's own MCP call results named. A
    coordinator handle need not name the session that delegated through it,
    so the id is what ties such a record to the session.
    */
    readonly observedDelegationIds: ReadonlySet<string>;
    readonly knownSessions: Set<string>;
    readonly ownedCoordinators: Set<string>;
    readonly tasksById: Map<string, SessionDelegatedTaskEvidence>;
    readonly peersById: Map<string, SessionPeerRequestEvidence>;
    readonly childSessionIds: Set<string>;
}

function didDiscoverChild(state: XacpxTraversalState, sessionId: string | null): boolean {
    if (!sessionId) return false;
    state.childSessionIds.add(sessionId);
    if (state.knownSessions.has(sessionId)) return false;
    state.knownSessions.add(sessionId);
    return true;
}

function didCollectCheckpointEntries<Entry extends { readonly provenanceConversation: string | null }, Evidence>(
    entries: readonly Entry[],
    isCoordinatorOwned: boolean,
    state: XacpxTraversalState,
    entryId: (entry: Entry) => string,
    childSession: (entry: Entry) => string | null,
    targetMap: Map<string, Evidence>,
    toEvidence: (entry: Entry) => Evidence
): boolean {
    let hasChanged = false;
    for (const entry of entries) {
        const expectedConversation = state.expectedProvenanceConversation;
        // A reused worker, observed ID or coordinator alias cannot override
        // authenticated provenance naming a different native conversation.
        if (expectedConversation !== null && entry.provenanceConversation !== null && entry.provenanceConversation !== expectedConversation) {
            continue;
        }
        const isProvenanceMatch = expectedConversation !== null && entry.provenanceConversation === expectedConversation;
        const child = childSession(entry);
        const id = entryId(entry);
        const isMatched =
            isCoordinatorOwned || isProvenanceMatch || state.observedDelegationIds.has(id) || (child !== null && state.knownSessions.has(child));
        if (!isMatched) continue;
        if (!targetMap.has(id)) {
            targetMap.set(id, toEvidence(entry));
            hasChanged = true;
        }
        if (didDiscoverChild(state, child)) hasChanged = true;
    }
    return hasChanged;
}

function didCollectCheckpointTasks(tasks: ParsedCheckpoint["tasks"], isCoordinatorOwned: boolean, state: XacpxTraversalState): boolean {
    return didCollectCheckpointEntries(
        tasks,
        isCoordinatorOwned,
        state,
        (task) => task.taskId,
        (task) => task.workerSession,
        state.tasksById,
        ({ provenanceConversation: _conversation, ...evidence }) => evidence
    );
}

function didCollectCheckpointPeers(peers: ParsedCheckpoint["peers"], isCoordinatorOwned: boolean, state: XacpxTraversalState): boolean {
    return didCollectCheckpointEntries(
        peers,
        isCoordinatorOwned,
        state,
        (peer) => peer.requestId,
        (peer) => peer.targetTransportSession,
        state.peersById,
        ({ provenanceConversation: _conversation, ...evidence }) => evidence
    );
}

function didCollectCheckpointEvidence(checkpoint: ParsedCheckpoint, state: XacpxTraversalState): boolean {
    const extractedThread = extractCoordinatorThreadId(checkpoint.coordinatorSession);
    const isCoordinatorOwned =
        state.knownSessions.has(checkpoint.coordinatorSession) || (extractedThread !== null && state.knownSessions.has(extractedThread));
    const didTasksChange = didCollectCheckpointTasks(checkpoint.tasks, isCoordinatorOwned, state);
    const didPeersChange = didCollectCheckpointPeers(checkpoint.peers, isCoordinatorOwned, state);
    let hasChanged = didTasksChange || didPeersChange;

    // A provenance or observed ID match owns that record and its actual child,
    // not the shared coordinator's whole checkpoint or all its ACP pins.
    if (isCoordinatorOwned && !state.ownedCoordinators.has(checkpoint.coordinatorSession)) {
        state.ownedCoordinators.add(checkpoint.coordinatorSession);
        if (!state.knownSessions.has(checkpoint.coordinatorSession)) {
            state.knownSessions.add(checkpoint.coordinatorSession);
            hasChanged = true;
        }
    }
    return hasChanged;
}

export interface SessionXacpxEvidence {
    readonly delegatedTasks: readonly SessionDelegatedTaskEvidence[];
    readonly peerRequests: readonly SessionPeerRequestEvidence[];
    readonly discoveredChildSessionIds: readonly string[];
    readonly ownedCoordinatorSessions: readonly string[];
}

/**
Collect authoritative delegated tasks and peer requests belonging to a session
(including transitive nested child delegations).

`observedDelegationIds` are the task and peer request ids the session's own
rollout recorded its MCP calls creating or watching. They match their exact
records only. Conversation provenance also matches records, never the whole
coordinator: one coordinator handle may serve more than one session.
*/
function resolveSessionXacpxEvidence(
    checkpoints: readonly ParsedCheckpoint[],
    seedIds: ReadonlySet<string>,
    nativeChatgptSessionId: string | null,
    observedDelegationIds: ReadonlySet<string>
): SessionXacpxEvidence {
    if (checkpoints.length === 0) {
        return { delegatedTasks: [], peerRequests: [], discoveredChildSessionIds: [], ownedCoordinatorSessions: [] };
    }
    const conversationDigest = nativeChatgptSessionId ? chatgptDigestFromNativeSessionId(nativeChatgptSessionId) : null;
    const state: XacpxTraversalState = {
        expectedProvenanceConversation: conversationDigest ? chatgptGoalConversationDigest(conversationDigest) : null,
        observedDelegationIds,
        knownSessions: new Set<string>(seedIds),
        ownedCoordinators: new Set<string>(),
        tasksById: new Map<string, SessionDelegatedTaskEvidence>(),
        peersById: new Map<string, SessionPeerRequestEvidence>(),
        childSessionIds: new Set<string>()
    };

    let hasChanged = true;
    while (hasChanged) {
        hasChanged = false;
        for (const checkpoint of checkpoints) {
            if (didCollectCheckpointEvidence(checkpoint, state)) hasChanged = true;
        }
    }

    return {
        delegatedTasks: state.tasksById
            .values()
            .toArray()
            .sort((a, b) => compareStrings(a.createdAt, b.createdAt)),
        peerRequests: state.peersById
            .values()
            .toArray()
            .sort((a, b) => compareStrings(a.createdAt, b.createdAt)),
        discoveredChildSessionIds: [...state.childSessionIds].sort(compareStrings),
        ownedCoordinatorSessions: [...state.ownedCoordinators].sort(compareStrings)
    };
}

/**
Exact task/peer ID and source-confirmed session-lineage queries on one checkpoint snapshot.
*/
export interface CoordinatorEvidenceReader {
    readonly forSession: (
        seedIds: ReadonlySet<string>,
        nativeChatgptSessionId: string | null,
        observedDelegationIds: ReadonlySet<string>
    ) => SessionXacpxEvidence;
    readonly byIds: (ids: ReadonlySet<string>) => Pick<SessionXacpxEvidence, "delegatedTasks" | "peerRequests">;
}

/**
Read the private checkpoints once for a diagnostics request. Exact-id joins and
lineage/provenance queries use the same retained evidence snapshot.
*/
export function createCoordinatorEvidenceReader(codexHome: string): CoordinatorEvidenceReader {
    const checkpoints = readAllCoordinatorCheckpoints(codexHome);
    const tasks = new Map<string, SessionDelegatedTaskEvidence>();
    const peers = new Map<string, SessionPeerRequestEvidence>();
    for (const checkpoint of checkpoints) {
        for (const { provenanceConversation: _conversation, ...task } of checkpoint.tasks) tasks.set(task.taskId, task);
        for (const { provenanceConversation: _conversation, ...peer } of checkpoint.peers) peers.set(peer.requestId, peer);
    }
    return {
        forSession: (seedIds, nativeChatgptSessionId, observedDelegationIds) =>
            resolveSessionXacpxEvidence(checkpoints, seedIds, nativeChatgptSessionId, observedDelegationIds),
        byIds: (ids) => ({
            delegatedTasks: [...ids].flatMap((id) => tasks.get(id) ?? []),
            peerRequests: [...ids].flatMap((id) => peers.get(id) ?? [])
        })
    };
}

function safeNonnegativeInteger(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safePositiveInteger(value: unknown, maximum: number): number | null {
    const integer = safeNonnegativeInteger(value);
    return integer !== null && integer > 0 && integer <= maximum ? integer : null;
}

function goalActiveElapsedMs(goal: Record<string, unknown>, observedUsage: Record<string, unknown> | null, now: number): number | null {
    const accumulated = safeNonnegativeInteger(observedUsage?.activeElapsedMs);
    if (accumulated === null) return null;
    if (goal.status !== "open" && goal.status !== "completion_requested") return accumulated;
    const resumedAt = safeIso(observedUsage?.lastResumedAt) ?? safeIso(goal.createdAt);
    if (!resumedAt || !Number.isFinite(now)) return null;
    const startedAtMs = Date.parse(resumedAt);
    return Number.isFinite(startedAtMs) ? accumulated + Math.max(0, Math.floor(now - startedAtMs)) : null;
}

const GOAL_DISPATCH_STATUSES = new Set(["pending", "claimed", "acknowledged", "ambiguous", "denied", "expired", "cancelled"]);
const GOAL_DISPATCH_MODES = new Set(["user_confirmed", "automatic"]);
const GOAL_CHECK_OUTCOMES = ["passed", "failed", "pending", "interrupted", "unavailable", "unknown", "blocked"] as const;

function parseLinkedGoalAttempt(value: unknown): SessionLinkedGoalAttemptEvidence | null {
    if (
        !isRecord(value) ||
        typeof value.status !== "string" ||
        !GOAL_DISPATCH_STATUSES.has(value.status) ||
        typeof value.mode !== "string" ||
        !GOAL_DISPATCH_MODES.has(value.mode)
    )
        return null;
    const requestedAt = safeIso(value.requestedAt);
    if (!requestedAt) return null;
    const deliveryEvidence =
        typeof value.deliveryEvidence === "string" && (CHATGPT_GOAL_DELIVERY_EVIDENCE as readonly string[]).includes(value.deliveryEvidence)
            ? value.deliveryEvidence
            : null;
    return {
        status: value.status,
        mode: value.mode,
        requestedAt,
        claimedAt: safeIso(value.claimedAt),
        settledAt: safeIso(value.settledAt),
        deliveryEvidence
    };
}

function linkedGoalLatestAttempt(goal: Record<string, unknown>): {
    readonly observed: boolean | null;
    readonly attempt: SessionLinkedGoalAttemptEvidence | null;
} {
    const isDispatchesObserved = Array.isArray(goal.recentDispatches);
    const isInFlightObserved = Object.hasOwn(goal, "inFlightDispatch");
    if (!isDispatchesObserved && !isInFlightObserved) return { observed: null, attempt: null };

    const rawAttempts: unknown[] = Array.isArray(goal.recentDispatches) ? [...goal.recentDispatches] : [];
    if (isInFlightObserved && goal.inFlightDispatch !== null && goal.inFlightDispatch !== undefined) {
        rawAttempts.push(goal.inFlightDispatch);
    }
    const attempts = rawAttempts.map(parseLinkedGoalAttempt);
    if (attempts.includes(null)) return { observed: null, attempt: null };
    const latest = attempts
        .filter((attempt): attempt is SessionLinkedGoalAttemptEvidence => attempt !== null)
        .toSorted((left, right) => compareStrings(left.requestedAt ?? "", right.requestedAt ?? ""))
        .at(-1);
    return { observed: true, attempt: latest ?? null };
}

function linkedGoalVerificationChecks(value: unknown): SessionLinkedGoalVerificationChecks | null {
    if (!Array.isArray(value) || value.length > 16) return null;
    const counts = Object.fromEntries(GOAL_CHECK_OUTCOMES.map((outcome) => [outcome, 0])) as Record<(typeof GOAL_CHECK_OUTCOMES)[number], number>;
    let staleCount = 0;
    let isStaleObserved = true;
    for (const check of value) {
        if (
            !isRecord(check) ||
            typeof check.outcome !== "string" ||
            !GOAL_CHECK_OUTCOMES.includes(check.outcome as (typeof GOAL_CHECK_OUTCOMES)[number])
        ) {
            return null;
        }
        counts[check.outcome as (typeof GOAL_CHECK_OUTCOMES)[number]] += 1;
        if (typeof check.stale === "boolean") {
            if (check.stale) staleCount += 1;
        } else {
            isStaleObserved = false;
        }
    }
    return {
        total: value.length,
        passed: counts.passed,
        failed: counts.failed,
        pending: counts.pending,
        interrupted: counts.interrupted,
        unavailable: counts.unavailable,
        unknown: counts.unknown,
        blocked: counts.blocked,
        stale: isStaleObserved ? staleCount : null
    };
}

function parseLinkedGoalFile(raw: unknown, expectedConversation: string, now: number): SessionLinkedGoalEvidence | null {
    if (!isRecord(raw) || raw.conversationDigest !== expectedConversation || !isRecord(raw.goal)) return null;
    const goal = raw.goal;
    if (typeof goal.id !== "string" || !UUID_PATTERN.test(goal.id)) return null;
    const observedUsage = isRecord(goal.observedUsage) ? goal.observedUsage : null;
    const budget = isRecord(goal.budget) ? goal.budget : null;
    const stopReason = isRecord(goal.stopReason) ? goal.stopReason : null;
    const progressPercent = safeNonnegativeInteger(goal.progressPercent);
    const latestAttempt = linkedGoalLatestAttempt(goal);
    const liveness = isRecord(goal.liveness)
        ? sessionLinkedGoalLivenessSchema.safeParse({
              waitReason: goal.liveness.waitReason,
              nextRecoveryAction: goal.liveness.nextRecoveryAction,
              pendingSince: goal.liveness.pendingSince,
              lastObservedAt: goal.liveness.lastObservedAt,
              lastSettlementAt: goal.liveness.lastSettlementAt,
              overdue: goal.liveness.overdue
          })
        : null;
    return {
        goalId: goal.id.toLowerCase(),
        status: typeof goal.status === "string" && goal.status.trim() ? goal.status.trim() : null,
        workspace: safeWorkspaceLabel(raw.workspaceLabel ?? raw.workspace),
        progressPercent: progressPercent !== null && progressPercent <= 100 ? progressPercent : null,
        stopCode: typeof stopReason?.code === "string" && stopReason.code.trim() ? stopReason.code.trim() : null,
        createdAt: safeIso(goal.createdAt),
        updatedAt: safeIso(goal.updatedAt),
        budget: {
            continuationsDispatched: safeNonnegativeInteger(observedUsage?.continuationsDispatched),
            maxContinuations: safePositiveInteger(budget?.maxContinuations, 100),
            activeElapsedMs: goalActiveElapsedMs(goal, observedUsage, now),
            maxWallTimeMinutes: safePositiveInteger(budget?.maxWallTimeMinutes, 1440),
            consecutiveNoProgress: safeNonnegativeInteger(observedUsage?.consecutiveNoProgress),
            maxNoProgressContinuations: safePositiveInteger(budget?.maxNoProgressContinuations, 10)
        },
        latestAttemptObserved: latestAttempt.observed,
        latestAttempt: latestAttempt.attempt,
        ...(Object.hasOwn(goal, "liveness") && { liveness: liveness?.success ? liveness.data : null }),
        verificationChecks: linkedGoalVerificationChecks(goal.observedChecks)
    };
}

/**
Read linked ChatGPT goal summaries for a `native:chatgpt:<digest>` session from
the gateway's private goal directory and report whether the bounded scan was
complete.
*/
export function readLinkedChatgptGoals(
    codexHome: string,
    nativeChatgptSessionId: string | null,
    now: number = Date.now()
): { readonly status: SessionLinkedGoalsStatus; readonly goals: SessionLinkedGoalEvidence[] } {
    const digest = nativeChatgptSessionId ? chatgptDigestFromNativeSessionId(nativeChatgptSessionId) : null;
    if (!digest) return { status: "unavailable", goals: [] };
    const expectedConversation = chatgptGoalConversationDigest(digest);
    const goalsDirectory = path.join(codexHome, "mcp-gateway", "goals");
    if (!isPrivateDirectory(goalsDirectory)) return { status: "unavailable", goals: [] };
    let names: string[];
    try {
        names = readdirSync(goalsDirectory).filter((name) => GOAL_FILE_PATTERN.test(name));
    } catch {
        return { status: "unavailable", goals: [] };
    }
    let isPartial = names.length > MAX_GOAL_FILES;
    const linked: SessionLinkedGoalEvidence[] = [];
    for (const name of names.slice(0, MAX_GOAL_FILES)) {
        const raw = readPrivateJsonFile(path.join(goalsDirectory, name), MAX_GOAL_FILE_BYTES);
        if (!isRecord(raw) || typeof raw.conversationDigest !== "string") {
            isPartial = true;
            continue;
        }
        if (raw.conversationDigest !== expectedConversation) continue;
        const parsed = parseLinkedGoalFile(raw, expectedConversation, now);
        if (parsed) linked.push(parsed);
        else isPartial = true;
    }
    linked.sort((a, b) => compareStrings(b.updatedAt ?? "", a.updatedAt ?? ""));
    return { status: isPartial ? "partial" : "observed", goals: linked };
}

function parseObservedTurnEntry(entry: unknown, digest: string): NativeObservedTurn | null {
    if (!isRecord(entry) || entry.conversationKey !== digest || typeof entry.turnKey !== "string" || !entry.turnKey) return null;
    const startedAt = safeIso(entry.startedAt);
    const endedAt = safeIso(entry.endedAt);
    const observedAt = safeIso(entry.observedAt);
    const outcome = entry.outcome === "completed" || entry.outcome === "cancelled" ? entry.outcome : null;
    if (!startedAt || !endedAt || !observedAt || !outcome) return null;
    return {
        turnKey: entry.turnKey,
        startedAt,
        endedAt,
        durationMs: typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs >= 0 ? entry.durationMs : null,
        interTurnMs: typeof entry.interTurnMs === "number" && Number.isFinite(entry.interTurnMs) && entry.interTurnMs >= 0 ? entry.interTurnMs : null,
        outcome,
        goalId: typeof entry.goalId === "string" && UUID_PATTERN.test(entry.goalId) ? entry.goalId.toLowerCase() : null,
        continuationDispatchId:
            typeof entry.continuationDispatchId === "string" && UUID_PATTERN.test(entry.continuationDispatchId)
                ? entry.continuationDispatchId.toLowerCase()
                : null,
        observedAt
    };
}

/**
Read content-free browser-observed terminal native ChatGPT turns for a
`native:chatgpt:<digest>` session from `goals/browser-turn-history.json`.
*/
export function readObservedChatgptTurns(
    codexHome: string,
    nativeChatgptSessionId: string | null
): { readonly status: NativeObservedTurnsStatus; readonly turns: NativeObservedTurn[] } {
    const digest = nativeChatgptSessionId ? chatgptDigestFromNativeSessionId(nativeChatgptSessionId) : null;
    if (!digest) return { status: "unavailable", turns: [] };
    const goalsDirectory = path.join(codexHome, "mcp-gateway", "goals");
    if (!isPrivateDirectory(goalsDirectory)) return { status: "unavailable", turns: [] };
    const raw = readPrivateJsonFile(path.join(goalsDirectory, "browser-turn-history.json"), MAX_TURN_HISTORY_BYTES);
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.turns)) return { status: "unavailable", turns: [] };
    const turns: NativeObservedTurn[] = [];
    let isPartial = false;
    for (const entry of raw.turns) {
        if (!isRecord(entry)) {
            isPartial = true;
            continue;
        }
        if (entry.conversationKey !== digest) {
            if (typeof entry.conversationKey !== "string") isPartial = true;
            continue;
        }
        const parsed = parseObservedTurnEntry(entry, digest);
        if (parsed) turns.push(parsed);
        else isPartial = true;
    }
    return {
        status: isPartial ? "partial" : "observed",
        turns: turns.sort((a, b) => compareStrings(a.startedAt, b.startedAt))
    };
}
