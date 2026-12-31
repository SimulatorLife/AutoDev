/**
The session report composer.

This is where the pieces of one session's evidence are joined: the rollouts
of every thread, the router's events for those threads, the live runtime
state, and the persisted router state. The result is the single report the
Console, the CLI and the skill wrapper all read.
*/

import {
    type AcpPinRecord,
    classifyToolFailure,
    clientVersionFromReportedBuild,
    compareStrings,
    extractCoordinatorThreadId,
    isAntigravitySessionClient,
    isClientOwnBuild,
    isCodexNativeSessionClient,
    type NativeInvocationEvidence,
    type NativeObservedTurn,
    nativeSessionHostId,
    type NativeTranscriptEvidence,
    type ObservedClientVersion,
    persistedClientVersionForSurface,
    SESSION_DIAGNOSTICS_SCHEMA,
    type SessionDiagnosticsAggregates,
    type SessionDiagnosticsReport,
    type SessionLinkedGoalEvidence,
    type SessionLinkedGoalsStatus,
    type SessionPagedSlice,
    type SessionRouterEventRow,
    type SessionRouterProviderStats,
    type SessionRouterSummary,
    type SessionThreadEfficiency,
    type SessionThreadItem,
    type SessionThreadPromptOverhead,
    type SessionThreadTrace,
    summarizeNativeTranscriptUsageAggregate
} from "@simulatorlife/autodev-core";

import { isExactThreadAcpPin, linkedAcpPinsForSession, matchThreadAcpPin, readAcpPinLedger } from "./acp-pins.ts";
import { queryChangeAttribution } from "./change-attribution.ts";
import {
    bindingTimestampsForNativeChatgpt,
    type ChatgptWorkspaceBindingEvidence,
    nativeChatgptSessionForCoordinator,
    readChatgptWorkspaceBindings,
    workspaceHistoryForNativeChatgpt,
    workspaceLabelForNativeChatgpt
} from "./chatgpt-bindings.ts";
import { isClaudeTranscriptSessionId } from "./claude-native-transcript.ts";
import { readClaudeNativeTranscript } from "./claude-native-transcript-file.ts";
import { coordinatorDelegationRecords, observedDelegationIds, summarizeDelegation } from "./delegation.ts";
import { buildEfficiencySummary, collectLiveDiagnostics, readLogSummaries } from "./live-context.ts";
import { type ObservedNativeSession, readNativeSessionEvidence } from "./native-session-evidence.ts";
import { findSessionRollouts, readHeadMeta, rolloutRoots } from "./rollout-discovery.ts";
import {
    observedClientSurface,
    observedClientVersion,
    readRouterEvents,
    routerEventsForPin,
    routerEventsForThread,
    shift,
    summarizeRouter,
    summarizeRouterForPin
} from "./router-events.ts";
import { type ResolvedLineageSeeds, resolveLineageSeeds } from "./session-lineage.ts";
import { traceThread } from "./thread-tracer.ts";
import { createCoordinatorEvidenceReader, readLinkedChatgptGoals, readObservedChatgptTurns, type SessionXacpxEvidence } from "./xacpx-evidence.ts";

/**
Whether a thread carries any activity.

A thread whose rollout holds nothing the report answers for is not part of
the report: a scoped report that listed every rollout file of a session would
show the session's other work as if it were the scope's.
*/
function hasThreadActivity(thread: SessionThreadTrace): boolean {
    if (thread.turns.length > 0 || (thread.items?.length ?? 0) > 0) return true;
    return Object.keys(thread.counts).length > 0;
}

const COLLATOR = new Intl.Collator();

function round1(value: number): number {
    return Math.round(value * 10) / 10;
}

function addCount(target: Record<string, number>, key: string): void {
    target[key] = (target[key] ?? 0) + 1;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type ThreadActivityTotals = Pick<
    SessionDiagnosticsAggregates,
    | "turnsTotal"
    | "turnsByOutcome"
    | "gapsCount"
    | "toolCallsCoverage"
    | "toolCallsTotal"
    | "toolCallsByName"
    | "toolFailuresTotal"
    | "toolFailuresByCategory"
    | "preToolUseBlocks"
>;

type TokenAndCompactionTotals = Pick<
    SessionDiagnosticsAggregates,
    | "totalTokens"
    | "inputTokens"
    | "cachedInputTokens"
    | "outputTokens"
    | "reasoningOutputTokens"
    | "peakInputTokens"
    | "cacheDrops"
    | "compactions"
    | "contextCompactedEvents"
    | "maxReplacementItems"
    | "maxReplacementBytes"
    | "maxReplacementImages"
    | "responseImageItems"
>;

type PromptTotals = Pick<
    SessionDiagnosticsAggregates,
    | "maxInitialDeveloperBytes"
    | "maxInitialDeveloperChars"
    | "maxInitialDeveloperTokens"
    | "maxSkillsCatalogBytes"
    | "maxSkillsLoaded"
    | "skillsByRoot"
    | "uniqueSkillsRead"
    | "skillReadCounts"
>;

type RouterTotals = Pick<
    SessionDiagnosticsAggregates,
    | "routerRequests"
    | "routerFailures"
    | "routerSkippedTotal"
    | "routerSkippedByReason"
    | "routerRetries"
    | "exhaustionWaits"
    | "transportErrors"
    | "providerHops"
    | "byProvider"
>;

/**
Add every count of `source` into `target`.
*/
function addCounts(target: Record<string, number>, source: Readonly<Record<string, number>>): void {
    for (const [key, count] of Object.entries(source)) target[key] = (target[key] ?? 0) + count;
}

/**
The larger of two optional measurements; null only when both are absent.
*/
function maxOrNull(current: number | null, next: number | null): number | null {
    if (next === null) return current;
    return current === null ? next : Math.max(current, next);
}

/**
Turns, gaps, tool calls and tool failures across every thread.

Tool calls are known only from rollouts: a session no rollout covers has its
tool calls reported as not covered, never as zero.
*/
function threadActivityTotals(threads: readonly SessionThreadTrace[]): ThreadActivityTotals {
    let toolCallsTotal = 0;
    const totals: Mutable<Omit<ThreadActivityTotals, "toolCallsCoverage" | "toolCallsTotal">> = {
        turnsTotal: 0,
        turnsByOutcome: {},
        gapsCount: 0,
        toolCallsByName: {},
        toolFailuresTotal: 0,
        toolFailuresByCategory: {},
        preToolUseBlocks: 0
    };
    const turnsByOutcome: Record<string, number> = {};
    const toolCallsByName: Record<string, number> = {};
    const toolFailuresByCategory: Record<string, number> = {};
    for (const thread of threads) {
        totals.turnsTotal += thread.turns.length;
        totals.gapsCount += thread.gaps.length;
        for (const turn of thread.turns) addCount(turnsByOutcome, turn.outcome);
        addCounts(toolCallsByName, thread.tools);
        for (const count of Object.values(thread.tools)) toolCallsTotal += count;
        for (const failure of thread.toolFailures) {
            const category = failure.category ?? classifyToolFailure(failure.detail, failure.input);
            addCount(toolFailuresByCategory, category);
            totals.toolFailuresTotal += 1;
            if (category === "pretooluse-hook") totals.preToolUseBlocks += 1;
        }
    }
    const isCovered = threads.length > 0;
    return {
        ...totals,
        turnsByOutcome,
        toolCallsCoverage: isCovered ? "observed" : "not_covered",
        toolCallsTotal: isCovered ? toolCallsTotal : null,
        toolCallsByName,
        toolFailuresByCategory
    };
}

/**
Token usage and compaction across every measured thread.
*/
function tokenAndCompactionTotals(efficiencies: readonly SessionThreadEfficiency[]): TokenAndCompactionTotals {
    const totals: Mutable<TokenAndCompactionTotals> = {
        totalTokens: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        peakInputTokens: 0,
        cacheDrops: 0,
        compactions: 0,
        contextCompactedEvents: 0,
        maxReplacementItems: 0,
        maxReplacementBytes: 0,
        maxReplacementImages: 0,
        responseImageItems: 0
    };
    for (const { tokens, compaction } of efficiencies) {
        totals.totalTokens += tokens.totalTokens;
        totals.inputTokens += tokens.inputTokens;
        totals.cachedInputTokens += tokens.cachedInputTokens;
        totals.outputTokens += tokens.outputTokens;
        totals.reasoningOutputTokens += tokens.reasoningOutputTokens;
        totals.peakInputTokens = Math.max(totals.peakInputTokens, tokens.peakInputTokens);
        totals.cacheDrops += tokens.cacheDrops;
        totals.compactions += compaction.count;
        totals.contextCompactedEvents += compaction.contextCompactedEvents;
        totals.maxReplacementItems = Math.max(totals.maxReplacementItems, compaction.maxReplacementItems);
        totals.maxReplacementBytes = Math.max(totals.maxReplacementBytes, compaction.maxReplacementBytes);
        totals.maxReplacementImages = Math.max(totals.maxReplacementImages, compaction.maxReplacementImages);
        totals.responseImageItems += compaction.responseImageItems;
    }
    return totals;
}

/**
The skill read counts of a session, keyed in the same order as a thread's.
*/
function sortedCounts(counts: Readonly<Record<string, number>>): Record<string, number> {
    const sorted: Record<string, number> = {};
    for (const key of Object.keys(counts).sort(compareStrings)) sorted[key] = counts[key] ?? 0;
    return sorted;
}

/**
Prompt overhead across every measured thread.

Sizes are maxima, because every thread carries its own copy of the prompt.
Skill reads are summed, because every read of a thread is a real read: the
session count of a skill is the number of times any thread read it.
*/
function promptTotals(prompts: readonly SessionThreadPromptOverhead[]): PromptTotals {
    const totals: Mutable<PromptTotals> = {
        maxInitialDeveloperBytes: 0,
        maxInitialDeveloperChars: 0,
        maxInitialDeveloperTokens: null,
        maxSkillsCatalogBytes: 0,
        maxSkillsLoaded: 0,
        skillsByRoot: {},
        uniqueSkillsRead: 0,
        skillReadCounts: {}
    };
    const skillsByRoot: Record<string, number> = {};
    const skillReadCounts: Record<string, number> = {};
    for (const prompt of prompts) {
        totals.maxInitialDeveloperBytes = Math.max(totals.maxInitialDeveloperBytes, prompt.initialDeveloperBytes);
        totals.maxInitialDeveloperChars = Math.max(totals.maxInitialDeveloperChars, prompt.initialDeveloperChars);
        totals.maxInitialDeveloperTokens = maxOrNull(totals.maxInitialDeveloperTokens, prompt.initialDeveloperTokens);
        totals.maxSkillsCatalogBytes = Math.max(totals.maxSkillsCatalogBytes, prompt.skillsCatalogBytes);
        totals.maxSkillsLoaded = Math.max(totals.maxSkillsLoaded, prompt.skillsLoaded);
        addCounts(skillsByRoot, prompt.skillsByRoot);
        addCounts(skillReadCounts, prompt.skillReadCounts);
    }
    const sortedReadCounts = sortedCounts(skillReadCounts);
    return {
        ...totals,
        skillsByRoot,
        uniqueSkillsRead: Object.keys(sortedReadCounts).length,
        skillReadCounts: sortedReadCounts
    };
}

function addProviderStats(target: Record<string, SessionRouterProviderStats>, source: Readonly<Record<string, SessionRouterProviderStats>>): void {
    for (const [provider, stats] of Object.entries(source)) {
        const existing = target[provider];
        target[provider] = {
            requests: (existing?.requests ?? 0) + stats.requests,
            failures: (existing?.failures ?? 0) + stats.failures,
            elapsedMs: (existing?.elapsedMs ?? 0) + stats.elapsedMs,
            toolCalls: (existing?.toolCalls ?? 0) + stats.toolCalls
        };
    }
}

/**
Router requests, failures, retries and provider hops across the session.
*/
function routerTotals(router: readonly SessionRouterSummary[]): RouterTotals {
    const totals: Mutable<RouterTotals> = {
        routerRequests: 0,
        routerFailures: 0,
        routerSkippedTotal: 0,
        routerSkippedByReason: {},
        routerRetries: 0,
        exhaustionWaits: 0,
        transportErrors: 0,
        providerHops: 0,
        byProvider: {}
    };
    const routerSkippedByReason: Record<string, number> = {};
    const byProvider: Record<string, SessionRouterProviderStats> = {};
    for (const summary of router) {
        totals.routerRequests += summary.requests;
        totals.routerFailures += summary.failures.length;
        totals.routerRetries += summary.retries ?? 0;
        totals.transportErrors += summary.transportErrors ?? 0;
        totals.exhaustionWaits += summary.exhaustionWaits?.count ?? 0;
        totals.providerHops += Math.max(0, summary.providerSequence.length - 1);
        addProviderStats(byProvider, summary.byProvider);
        const skippedEntries = summary.skipped ?? [];
        for (const skipped of skippedEntries) {
            totals.routerSkippedTotal += 1;
            addCount(routerSkippedByReason, skipped.reason);
        }
    }
    return { ...totals, routerSkippedByReason, byProvider };
}

/**
The session-wide rollups every surface shows first.
When a session has observed native context, `nativeTranscript` (which may be
null when no transcript was read) populates the coverage-aware `nativeUsage`
aggregate without mixing into Codex rollout thread totals or Router accounting.
*/
export function computeAggregates(
    threads: readonly SessionThreadTrace[],
    router: readonly SessionRouterSummary[],
    nativeTranscript?: NativeTranscriptEvidence | null
): SessionDiagnosticsAggregates {
    const efficiencies = threads.flatMap((thread) => (thread.efficiency ? [thread.efficiency] : []));
    const tokens = tokenAndCompactionTotals(efficiencies);
    return {
        threadCount: threads.length,
        ...tokens,
        cacheHitPct: tokens.inputTokens > 0 ? round1((tokens.cachedInputTokens / tokens.inputTokens) * 100) : null,
        reasoningPct: tokens.outputTokens > 0 ? round1((tokens.reasoningOutputTokens / tokens.outputTokens) * 100) : null,
        ...promptTotals(efficiencies.map((efficiency) => efficiency.prompt)),
        ...threadActivityTotals(threads),
        ...routerTotals(router),
        ...(nativeTranscript !== undefined && { nativeUsage: summarizeNativeTranscriptUsageAggregate(nativeTranscript) })
    };
}

/**
The delegated task a report answers for.

A task runs in a worker session, and a worker session may be reused by a
later task of the same coordinator. The scope therefore carries the task's
own window: the report is the window of the worker session plus the work
attributable to the task's descendants, and never the session's other work.
*/
export interface TaskReportScope {
    readonly taskId: string;
    /**
  The session that delegated the task.
  */
    readonly parentSessionId: string;
    /**
  The session the task ran in.
  */
    readonly workerSession: string;
    /**
  When the task started.
  */
    readonly startedAt: string;
    /**
  When the task reached a terminal state, when it has.
  */
    readonly endedAt: string | null;
    /**
  True when another retained task ran in the same worker session.
  */
    readonly sharedWorker: boolean;
}

/**
How one session's diagnostics should be read.
*/
export interface SessionDiagnosticsOptions {
    /**
  The session or thread id being inspected.
  */
    readonly id: string;
    readonly codexHome: string;
    readonly routerLog: string;
    /**
    Trusted Runtime-derived standard Claude project root; never query-controlled.
    */
    readonly claudeProjectsRoot?: string | undefined;
    /**
  Skip everything that reads live state.
  */
    readonly offline: boolean;
    readonly includeEfficiency: boolean;
    readonly includeEvents: boolean;
    readonly eventsLimit: number;
    readonly eventsOffset: number;
    readonly includeItems: boolean;
    readonly itemsLimit: number;
    readonly itemsOffset: number;
    /**
  Narrow the events and items to one thread of the session.
  */
    readonly threadId?: string | undefined;
    readonly repoRoot?: string | null | undefined;
    /**
  The router's status, read in-process instead of over loopback.
  */
    readonly routerStatus?: (() => unknown) | undefined;
    /**
  Scope the report to one delegated task instead of the whole session.
  */
    readonly taskScope?: TaskReportScope | undefined;
    readonly changesLimit?: number | undefined;
    readonly changesOffset?: number | undefined;
}

/**
Slice a bounded page out of a longer list.
*/
function paginate<T>(items: readonly T[], limit: number, offset: number): SessionPagedSlice<T> {
    const total = items.length;
    const page = items.slice(offset, offset + limit);
    return {
        items: page,
        total,
        limit,
        offset,
        hasMore: offset + page.length < total
    };
}

/**
The router events of the whole session, de-duplicated and in order.
*/
function sessionRouterEvents(
    threads: readonly SessionThreadTrace[],
    standalonePins: readonly AcpPinRecord[],
    acpPins: readonly AcpPinRecord[],
    rows: readonly SessionRouterEventRow[]
): SessionRouterEventRow[] {
    const seen = new Set<string>();
    const events: SessionRouterEventRow[] = [];
    const addEvents = (list: readonly SessionRouterEventRow[]) => {
        for (const event of list) {
            const key = `${event.at}\0${event.requestId}\0${event.phase}`;
            if (seen.has(key)) continue;
            seen.add(key);
            events.push(event);
        }
    };
    for (const thread of threads) addEvents(routerEventsForThread(thread, rows, matchThreadAcpPin(thread, acpPins)));
    for (const pin of standalonePins) addEvents(routerEventsForPin(pin, rows));
    return events.sort((a, b) => COLLATOR.compare(a.at, b.at));
}

interface ResolvedNativeContext {
    readonly native: (ObservedNativeSession & { readonly observedTurns?: readonly NativeObservedTurn[] }) | undefined;
    readonly linkedGoals: readonly SessionLinkedGoalEvidence[];
    readonly linkedGoalsStatus?: SessionLinkedGoalsStatus;
    readonly hasNativeChatgptEvidence: boolean;
}

/**
The observed host-native session an operator's own session id names.

A host shows its operator the session id it owns (`mvs_...` for MiniMax
Code, a UUID for Claude Code), and AutoDev records that session under an
identity namespaced by the client that owns it. The host's id is therefore
an alias for the namespaced identity, and an operator who pastes the id
their own host showed them must reach the same session.

The alias resolves only against observed evidence, and only when it is
unambiguous: two clients that report the same host id name two different
sessions, and neither of them may be guessed.
*/
function findNativeSessionByHostId(sessions: readonly ObservedNativeSession[], requestedId: string): ObservedNativeSession | undefined {
    const matches = sessions.filter((session) => nativeSessionHostId(session.id) === requestedId);
    return matches.length === 1 ? matches[0] : undefined;
}

function resolveNativeContext(input: {
    readonly codexHome: string;
    readonly routerLog: string;
    readonly requestedId: string;
    readonly resolvedNativeParentId: string | null;
    readonly chatgptBindings: readonly ChatgptWorkspaceBindingEvidence[];
    readonly threads: readonly SessionThreadTrace[];
    readonly acpPins: readonly AcpPinRecord[];
    readonly xacpxEvidence: SessionXacpxEvidence;
}): ResolvedNativeContext {
    const nativeLookupId = input.resolvedNativeParentId ?? (input.requestedId.startsWith("native:") ? input.requestedId : null);
    const observedNativeSessions = readNativeSessionEvidence(input.routerLog);
    // Codex shares the verified rollout's own identity, unlike namespaced external hosts.
    const hasManagedIdentity = input.acpPins.some((pin) => pin.sessionId === input.requestedId || pin.acpSessionId === input.requestedId);
    const codexRoot = hasManagedIdentity
        ? undefined
        : observedNativeSessions.find((session) => session.id === input.requestedId && isCodexNativeSessionClient(session.clientSurface));
    const observedNative =
        codexRoot ??
        (nativeLookupId === null ? undefined : observedNativeSessions.find((session) => session.id === nativeLookupId)) ??
        findNativeSessionByHostId(observedNativeSessions, input.requestedId);
    const bindingWorkspace = nativeLookupId === null ? null : workspaceLabelForNativeChatgpt(nativeLookupId, input.chatgptBindings);
    const bindingWorkspaceHistory = nativeLookupId === null ? [] : workspaceHistoryForNativeChatgpt(nativeLookupId, input.chatgptBindings);
    const bindingStamps = nativeLookupId === null ? null : bindingTimestampsForNativeChatgpt(nativeLookupId, input.chatgptBindings);
    const linkedGoalsRead = nativeLookupId === null ? null : readLinkedChatgptGoals(input.codexHome, nativeLookupId);
    const linkedGoals = linkedGoalsRead?.goals ?? [];
    const observedTurnsRead = readObservedChatgptTurns(input.codexHome, nativeLookupId);
    const observedTurns = observedTurnsRead.turns;
    const mergedWorkspaceHistory = [...new Set([...(observedNative?.workspaceHistory ?? []), ...bindingWorkspaceHistory])];
    const fallbackLastObservedAt =
        [
            bindingStamps?.latestActivityAt,
            ...input.xacpxEvidence.delegatedTasks.map((task) => task.updatedAt),
            ...input.xacpxEvidence.peerRequests.map((peer) => peer.updatedAt),
            ...input.acpPins.map((pin) => pin.updatedAt),
            ...linkedGoals.map((goal) => goal.updatedAt),
            ...observedTurns.map((turn) => turn.observedAt)
        ]
            .filter((value): value is string => typeof value === "string" && value.length > 0)
            .sort(compareStrings)
            .at(-1) ?? null;
    const fallbackFirstObservedAt =
        [
            observedNative?.firstObservedAt,
            bindingStamps?.firstAdmittedAt,
            ...input.xacpxEvidence.delegatedTasks.map((task) => task.createdAt),
            ...input.acpPins.map((pin) => pin.createdAt),
            ...linkedGoals.map((goal) => goal.createdAt),
            ...observedTurns.map((turn) => turn.startedAt)
        ]
            .filter((value): value is string => typeof value === "string" && value.length > 0)
            .sort(compareStrings)[0] ?? null;
    const hasNativeChatgptEvidence =
        input.resolvedNativeParentId !== null &&
        (observedNative !== undefined ||
            input.threads.length > 0 ||
            input.acpPins.length > 0 ||
            input.xacpxEvidence.delegatedTasks.length > 0 ||
            input.xacpxEvidence.peerRequests.length > 0 ||
            linkedGoals.length > 0 ||
            observedTurns.length > 0 ||
            bindingWorkspace !== null);
    let native: ResolvedNativeContext["native"];
    if (observedNative) {
        native = {
            ...observedNative,
            firstObservedAt: fallbackFirstObservedAt ?? observedNative.firstObservedAt ?? null,
            workspace: observedNative.workspaceBindingObserved ? observedNative.workspace : (observedNative.workspace ?? bindingWorkspace),
            ...(mergedWorkspaceHistory.length > 0 && { workspaceHistory: mergedWorkspaceHistory }),
            observedTurnsStatus: observedTurnsRead.status,
            observedTurns
        };
    } else if (hasNativeChatgptEvidence && fallbackLastObservedAt !== null && input.resolvedNativeParentId !== null) {
        native = {
            id: input.resolvedNativeParentId,
            clientSurface: "chatgpt" as const,
            firstObservedAt: fallbackFirstObservedAt,
            startedAt: null,
            lastObservedAt: fallbackLastObservedAt,
            endedAt: null,
            lastEvent: null,
            model: null,
            workspace: bindingWorkspace,
            ...(mergedWorkspaceHistory.length > 0 && { workspaceHistory: mergedWorkspaceHistory }),
            observedTurnsStatus: observedTurnsRead.status,
            observedTurns
        };
    }
    return {
        native,
        linkedGoals,
        ...(linkedGoalsRead && { linkedGoalsStatus: linkedGoalsRead.status }),
        hasNativeChatgptEvidence
    };
}

/**
The session identities the report is about.

The requested id names the session the operator asked for, and a pin
without a parent names the root of its own lineage: a delegated child's pin
names the session that delegated it, so only a parentless pin speaks for
the session it belongs to.
*/
function ownSessionIdentities(input: {
    readonly requestedId: string;
    readonly threads: readonly SessionThreadTrace[];
    readonly acpPins: readonly AcpPinRecord[];
}): Set<string> {
    const ids = new Set<string>([input.requestedId]);
    const requestedThread = input.threads.find((thread) => thread.id === input.requestedId);
    if (requestedThread?.sessionId) ids.add(requestedThread.sessionId);
    for (const pin of input.acpPins) {
        if (pin.parentSessionId !== null) continue;
        ids.add(pin.sessionId);
        if (pin.acpSessionId !== null) ids.add(pin.acpSessionId);
    }
    return ids;
}

function resolveRootIdentity(input: {
    readonly native: ResolvedNativeContext["native"];
    readonly hasNativeChatgptEvidence: boolean;
    readonly resolvedNativeParentId: string | null;
    readonly threads: readonly SessionThreadTrace[];
    readonly acpPins: readonly AcpPinRecord[];
    readonly chatgptBindings: readonly ChatgptWorkspaceBindingEvidence[];
    readonly rows: readonly SessionRouterEventRow[];
    readonly requestedId: string;
    readonly delegatedWorkerSessionIds: readonly string[];
}): {
    readonly rootSessionId: string | null;
    readonly clientSurface: SessionDiagnosticsReport["clientSurface"];
    /**
  The root thread that is the originating client's own session: no
  managed worker pin, parent or native host record stands in for it.
  */
    readonly originatingThreadId: string | null;
    /**
  The origin the canonical pin ledger kept for this session, with the
  source the peer reported it from.
  */
    readonly clientVersionOrigin: ObservedClientVersion | undefined;
    /**
  The identities whose router requests are the session's own: the client
  version is only read from a request made on one of them.
  */
    readonly ownThreadIds: readonly string[];
    /**
  True when the canonical pin ledger holds this session's own origin, so
  the session is managed: its rollout was written by the executor that ran
  the turn, and the build it recorded is the executor's.
  */
    readonly isManaged: boolean;
} {
    const confirmedNativeParentId = input.hasNativeChatgptEvidence ? input.resolvedNativeParentId : null;
    const pinRootId =
        confirmedNativeParentId ??
        input.acpPins.map((pin) => extractCoordinatorThreadId(pin.parentSessionId)).find((id): id is string => id !== null) ??
        input.acpPins[0]?.sessionId ??
        null;
    const ownSessionIds = ownSessionIdentities(input);
    const childPinThreadIds = new Set(
        input.acpPins
            .filter(
                (pin) =>
                    (pin.parentSessionId !== null && ownSessionIds.has(pin.parentSessionId)) ||
                    extractCoordinatorThreadId(pin.parentSessionId) !== null ||
                    nativeChatgptSessionForCoordinator(pin.parentSessionId, input.chatgptBindings) !== null
            )
            .flatMap((pin) => (pin.acpSessionId ? [pin.sessionId, pin.acpSessionId] : [pin.sessionId]))
    );
    // A delegated task runs in a worker session of its own, so the worker's
    // rollout is the root thread of that session. It is never the
    // originating thread of the session that delegated it: the build the
    // worker's rollout recorded is the worker's engine's, not the
    // delegating client's.
    const delegatedWorkerSessions = new Set(input.delegatedWorkerSessionIds);
    const isOwnRootThread = (thread: SessionThreadTrace): boolean => {
        const sessionId = thread.sessionId ?? thread.id;
        if (ownSessionIds.has(thread.id) || ownSessionIds.has(sessionId)) return true;
        return !delegatedWorkerSessions.has(sessionId);
    };
    const originatingThread = input.threads.find(
        (thread) => thread.parentId === null && !childPinThreadIds.has(thread.id) && isOwnRootThread(thread)
    );
    const rootThread = originatingThread ?? input.threads.find((thread) => thread.parentId === null);
    const rootSessionId =
        input.native?.id ?? confirmedNativeParentId ?? rootThread?.sessionId ?? rootThread?.id ?? input.threads[0]?.sessionId ?? pinRootId;
    // The canonical pin ledger keeps the origin the peer reported, with the
    // source it came from, so it outlives a restart of the Runtime and the
    // rotation of the router's own events. The origin belongs to the
    // session's own thread: a delegated child's pin is the child's. Only a
    // qualifying own root thread is an originating rollout -- a fallback
    // root thread can be a delegated worker's, and that describes the
    // child, never the client that opened this session.
    const originThread = originatingThread;
    const threadPin = originThread === undefined ? null : matchThreadAcpPin(originThread, input.acpPins);
    // A managed session may have no rollout at all: its own parentless pin
    // is then the only record of the client that opened it.
    const rootPin =
        input.acpPins.find(
            (pin) =>
                pin.parentSessionId === null &&
                (ownSessionIds.has(pin.sessionId) || (pin.acpSessionId !== null && ownSessionIds.has(pin.acpSessionId)))
        ) ?? null;
    const originPin = threadPin ?? rootPin;
    // A managed session's rollout was written by the executor that ran the
    // turn, so the build it recorded is the executor's. The client's own
    // build is the one the request reported or the pin kept.
    const isManaged = originPin !== null;
    // A managed session has no rollout to name its client: the peer host
    // reported the surface with the request that opened the session. Only
    // the session's own requests are evidence for it.
    const ownThreadIds = [...new Set([...ownSessionIds, originThread?.id, originThread?.sessionId].filter((id): id is string => id !== undefined))];
    const requestSurface = observedClientSurface(input.rows, ownThreadIds);
    const clientSurface =
        input.native?.clientSurface ??
        (input.hasNativeChatgptEvidence
            ? "chatgpt"
            : isManaged
              ? (originPin?.clientSurface ?? requestSurface ?? null)
              : (originatingThread?.clientSurface ?? requestSurface ?? null));
    // The origin belongs to the surface it was reported beside: a pin that
    // named another client never lends its build, and the build it kept
    // belongs to the surface that reported it.
    const clientVersionOrigin =
        originPin !== null && originPin.clientSurface === clientSurface
            ? persistedClientVersionForSurface(originPin.clientVersion, clientSurface)
            : undefined;
    return {
        rootSessionId,
        clientSurface,
        originatingThreadId: input.native === undefined && !input.hasNativeChatgptEvidence ? (originatingThread?.id ?? null) : null,
        clientVersionOrigin,
        ownThreadIds,
        isManaged
    };
}

/**
The version the originating client reported about itself.

Two production sources carry it. A Codex client records the build it ran in
the session metadata it wrote itself; a peer host reports the build it runs
in the request that opens a managed session. Either is the client's own
version only when the reporting program is the client: an app or an
extension that embeds the Codex core reports the core's build, which stays
engine evidence and is never presented as the app's version.
*/
function resolveClientVersion(input: {
    readonly clientSurface: SessionDiagnosticsReport["clientSurface"];
    readonly originatingThread: SessionThreadTrace | null;
    readonly threadIds: readonly (string | null | undefined)[];
    readonly rows: readonly SessionRouterEventRow[];
    readonly persisted: ObservedClientVersion | undefined;
    readonly isManaged: boolean;
}): ObservedClientVersion | undefined {
    const fromSessionMeta =
        clientVersionFromReportedBuild(input.clientSurface, input.originatingThread?.cliVersion ?? null, "codex_session_meta") ?? undefined;
    const fromRows = observedClientVersion(input.rows, input.threadIds, input.clientSurface);
    // The canonical pin ledger kept the origin the peer reported, with its
    // source, so a session that outlives the router's own events still
    // carries the build its client reported.
    const persisted = input.persisted !== undefined && isClientOwnBuild(input.clientSurface, input.persisted.source) ? input.persisted : undefined;
    // The client's own report comes first: the exact root request's
    // version, then the origin the canonical pin kept. The build a rollout
    // recorded is the client's own only when the client wrote that rollout:
    // a managed session's rollout was written by the executor that ran the
    // turn, so its build is the executor's and never the client's.
    if (input.isManaged) return fromRows ?? persisted;
    return fromRows ?? persisted ?? fromSessionMeta;
}

/**
The evidence one session's report is composed from.

The same evidence answers the client identity, so the identity of the
session that delegated a task is read from that session's own evidence and
never from the task's.
*/
interface ResolvedSessionEvidence {
    readonly ledgerPins: readonly AcpPinRecord[];
    readonly chatgptBindings: readonly ChatgptWorkspaceBindingEvidence[];
    readonly resolvedNativeParentId: string | null;
    readonly xacpxEvidence: SessionXacpxEvidence;
    readonly threads: readonly SessionThreadTrace[];
    readonly acpPins: readonly AcpPinRecord[];
    readonly standalonePins: readonly AcpPinRecord[];
    readonly delegatedTasks: SessionXacpxEvidence["delegatedTasks"];
    readonly peerRequests: SessionXacpxEvidence["peerRequests"];
    readonly rows: readonly SessionRouterEventRow[];
    readonly native: ResolvedNativeContext["native"];
    readonly linkedGoals: readonly SessionLinkedGoalEvidence[];
    readonly linkedGoalsStatus?: SessionLinkedGoalsStatus;
    readonly hasNativeChatgptEvidence: boolean;
    readonly rootSessionId: string | null;
    readonly clientSurface: SessionDiagnosticsReport["clientSurface"];
    readonly originatingThreadId: string | null;
    readonly clientVersion: ObservedClientVersion | undefined;
}

/**
Read the evidence of one session.

The scope decides what the evidence covers: a session's own work, or the
window of one delegated task inside it.
*/
function resolveSessionEvidence(options: SessionDiagnosticsOptions): ResolvedSessionEvidence {
    const ledgerPins = readAcpPinLedger(options.codexHome);
    const chatgptBindings = readChatgptWorkspaceBindings(options.codexHome);
    const { resolvedNativeParentId, xacpxEvidence, threads, acpPins, standalonePins } = resolveSessionLineage(options, ledgerPins, chatgptBindings);
    const taskScope = options.taskScope;
    const { delegatedTasks, peerRequests } = resolveDelegationScope(xacpxEvidence, taskScope);

    const stamps = [
        ...threads.flatMap((thread) => [thread.start, thread.end]),
        ...acpPins.flatMap((pin) => [pin.createdAt, pin.updatedAt, pin.closedAt]),
        ...delegatedTasks.flatMap((task) => [task.createdAt, task.updatedAt])
    ]
        .filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)))
        .sort(compareStrings);
    const routerRange = resolveRouterRange(stamps, taskScope);
    const rows = routerRange === null ? [] : readRouterEvents(options.routerLog, routerRange.start, routerRange.end);
    const { native, linkedGoals, linkedGoalsStatus, hasNativeChatgptEvidence } = resolveNativeContext({
        codexHome: options.codexHome,
        routerLog: options.routerLog,
        requestedId: options.id,
        resolvedNativeParentId,
        chatgptBindings,
        threads,
        acpPins,
        xacpxEvidence
    });
    const { rootSessionId, clientSurface, originatingThreadId, clientVersionOrigin, ownThreadIds, isManaged } = resolveRootIdentity({
        native,
        hasNativeChatgptEvidence,
        resolvedNativeParentId,
        threads,
        acpPins,
        chatgptBindings,
        rows,
        requestedId: options.id,
        // A task's worker runs in a session of its own, so the worker's
        // rollout is a root thread of that session and never the
        // delegating session's own root thread.
        delegatedWorkerSessionIds: xacpxEvidence.delegatedTasks.flatMap((task) => (task.workerSession ? [task.workerSession] : []))
    });
    return {
        ledgerPins,
        chatgptBindings,
        resolvedNativeParentId,
        xacpxEvidence,
        threads,
        acpPins,
        standalonePins,
        delegatedTasks,
        peerRequests,
        rows,
        native,
        linkedGoals,
        ...(linkedGoalsStatus && { linkedGoalsStatus }),
        hasNativeChatgptEvidence,
        rootSessionId,
        clientSurface,
        originatingThreadId,
        // A delegated task's own evidence is the worker's, so it speaks for
        // the worker and never for the client that started the delegation.
        clientVersion:
            taskScope === undefined
                ? resolveClientVersion({
                      clientSurface,
                      originatingThread: threads.find((thread) => thread.id === originatingThreadId) ?? null,
                      threadIds: ownThreadIds,
                      rows,
                      persisted: clientVersionOrigin,
                      isManaged
                  })
                : undefined
    };
}

/**
The originating client's identity for a delegated task.

A task runs in a worker session, and the client that started the delegation
is the session that delegated it. Only that session's own evidence speaks
for that client: the worker's metadata and rows describe the worker, never
the client that asked for the work. The coordinator journal named the
delegating session, so the task's client evidence is that session's.

The delegating session is resolved by its exact identity: the coordinator
session the journal named, and the thread id extracted from it. A worker
rollout is the root thread of the worker's own session, so it never lends
the client the build its own engine recorded.
*/
function resolveTaskParentIdentity(
    options: SessionDiagnosticsOptions,
    taskScope: TaskReportScope
): {
    readonly clientSurface: SessionDiagnosticsReport["clientSurface"];
    readonly clientVersion: ObservedClientVersion | undefined;
} {
    const coordinatorThreadId = extractCoordinatorThreadId(taskScope.parentSessionId);
    const parentIds = [taskScope.parentSessionId, coordinatorThreadId].filter((id): id is string => id !== null);
    const parent = resolveSessionEvidence({
        ...options,
        // A coordinator handle names the session inside it: the delegating
        // session's own evidence is that session's.
        id: coordinatorThreadId ?? taskScope.parentSessionId,
        taskScope: undefined,
        threadId: undefined,
        includeItems: false
    });
    const parentThread =
        parent.threads.find((thread) => parentIds.includes(thread.id)) ??
        parent.threads.find((thread) => thread.sessionId !== null && parentIds.includes(thread.sessionId) && thread.parentId === null);
    const parentPin =
        parent.acpPins.find((pin) => pin.sessionId === taskScope.parentSessionId) ??
        parent.acpPins.find((pin) => parentIds.includes(pin.sessionId)) ??
        parent.acpPins.find((pin) => pin.acpSessionId !== null && parentIds.includes(pin.acpSessionId)) ??
        null;
    const parentThreadIds = [...parentIds, parentThread?.id, parentThread?.sessionId].filter((id): id is string => id !== null && id !== undefined);
    // A managed delegating session's rollout was written by the executor
    // that ran the turn, so the build it recorded is the executor's. The
    // client's own build is the one the request reported or the pin kept.
    const isManaged = parentPin !== null;
    const requestSurface = observedClientSurface(parent.rows, parentThreadIds);
    const clientSurface =
        parent.native?.clientSurface ??
        (parent.hasNativeChatgptEvidence
            ? "chatgpt"
            : isManaged
              ? (parentPin?.clientSurface ?? parentThread?.clientSurface ?? requestSurface ?? null)
              : (parentThread?.clientSurface ?? requestSurface ?? null));
    // The delegating client's own build: the build its own session
    // recorded, else the build the peer host reported beside its own
    // identifier, else the origin the canonical pin ledger kept.
    const fromSessionMeta = clientVersionFromReportedBuild(clientSurface, parentThread?.cliVersion ?? null, "codex_session_meta") ?? undefined;
    const fromRows = observedClientVersion(parent.rows, parentThreadIds, clientSurface);
    // The origin the canonical pin ledger kept belongs to the surface that
    // reported it: a pin that named another client never lends its build.
    const persistedOrigin =
        parentPin !== null && parentPin.clientSurface === clientSurface
            ? persistedClientVersionForSurface(parentPin.clientVersion, clientSurface)
            : undefined;
    const persisted = persistedOrigin !== undefined && isClientOwnBuild(clientSurface, persistedOrigin.source) ? persistedOrigin : undefined;
    return { clientVersion: isManaged ? (fromRows ?? persisted) : (fromRows ?? persisted ?? fromSessionMeta), clientSurface };
}

/**
Expose Antigravity invocation hooks only for the exact whole native session.
A task, thread, managed pin alias or ambiguous rollout identity cannot borrow
the native root's evidence.
*/
function readNativeInvocationEvidence(
    options: SessionDiagnosticsOptions,
    native: ResolvedNativeContext["native"],
    ledgerPins: readonly AcpPinRecord[],
    threads: readonly SessionThreadTrace[]
): NativeInvocationEvidence | null {
    if (options.taskScope !== undefined || options.threadId !== undefined || !isAntigravitySessionClient(native?.clientSurface)) return null;
    const hostId = nativeSessionHostId(native.id);
    if (hostId === null || (options.id !== native.id && options.id !== hostId)) return null;
    const isMatch = (id: string | null) => id === hostId || id === native.id;
    if (
        ledgerPins.some((pin) => isMatch(pin.sessionId) || isMatch(pin.acpSessionId)) ||
        threads.some((thread) => isMatch(thread.id) || isMatch(thread.sessionId))
    )
        return null;
    return native.invocationEvidence ?? null;
}

/**
Read only the exact observed Claude native root's own transcript. A child,
task/thread window, managed pin alias or ambiguous rollout identity cannot
borrow the native root's evidence.
*/
function readNativeTranscript(
    options: SessionDiagnosticsOptions,
    native: ResolvedNativeContext["native"],
    ledgerPins: readonly AcpPinRecord[],
    threads: readonly SessionThreadTrace[]
): NativeTranscriptEvidence | null {
    if (
        options.claudeProjectsRoot === undefined ||
        options.taskScope !== undefined ||
        options.threadId !== undefined ||
        native?.clientSurface !== "claude_code"
    )
        return null;
    const hostId = nativeSessionHostId(native.id);
    if (hostId === null || !isClaudeTranscriptSessionId(hostId) || (options.id !== native.id && options.id !== hostId)) return null;
    const isMatch = (id: string | null) => id === hostId || id === native.id;
    if (
        ledgerPins.some((pin) => isMatch(pin.sessionId) || isMatch(pin.acpSessionId)) ||
        threads.some((thread) => isMatch(thread.id) || isMatch(thread.sessionId))
    )
        return null;
    return readClaudeNativeTranscript(options.claudeProjectsRoot, hostId);
}

function serializeNativeSession(
    native: ResolvedNativeContext["native"],
    transcript: NativeTranscriptEvidence | null,
    invocationEvidence: NativeInvocationEvidence | null
): SessionDiagnosticsReport["nativeSession"] | null {
    if (!native) return null;
    return {
        ...(native.firstObservedAt !== undefined && { firstObservedAt: native.firstObservedAt }),
        startedAt: native.startedAt,
        lastObservedAt: native.lastObservedAt,
        endedAt: native.endedAt,
        ...(native.lastEvent !== undefined && { lastEvent: native.lastEvent }),
        ...(native.provider !== undefined && { provider: native.provider }),
        model: native.model,
        ...(native.role !== undefined && { role: native.role }),
        workspace: native.workspace,
        ...(native.workspaceBindingObserved && { workspaceBindingObserved: true }),
        ...(native.workspaceHistory && native.workspaceHistory.length > 0 && { workspaceHistory: native.workspaceHistory }),
        ...(native.observedTurnsStatus !== undefined && { observedTurnsStatus: native.observedTurnsStatus }),
        ...(native.observedTurns !== undefined && { observedTurns: native.observedTurns }),
        ...(transcript !== null && { transcript }),
        ...(invocationEvidence !== null && { invocationEvidence })
    };
}

/**
The scope a report answers for: a whole session, or one task inside it.
*/
function resolveReportScope(
    options: SessionDiagnosticsOptions,
    taskScope: SessionDiagnosticsOptions["taskScope"]
): NonNullable<SessionDiagnosticsReport["scope"]> {
    if (taskScope === undefined) return { kind: "session", id: options.id };
    return {
        kind: "task",
        id: taskScope.taskId,
        parentSessionId: taskScope.parentSessionId,
        workerSession: taskScope.workerSession,
        startedAt: taskScope.startedAt,
        endedAt: taskScope.endedAt,
        sharedWorker: taskScope.sharedWorker
    };
}

/**
The threads of the session's rollouts, the ACP pins linked to them, and the
pins that belong to no thread of this session.
*/
function resolveSessionThreads(input: {
    readonly options: SessionDiagnosticsOptions;
    readonly taskScope: SessionDiagnosticsOptions["taskScope"];
    readonly initialSeeds: ReadonlySet<string>;
    readonly initialPins: readonly AcpPinRecord[];
    readonly discoveredChildSessionIds: readonly string[];
    readonly ledgerPins: readonly AcpPinRecord[];
}): {
    readonly threads: readonly SessionThreadTrace[];
    readonly acpPins: readonly AcpPinRecord[];
    readonly standalonePins: readonly AcpPinRecord[];
} {
    const pinExtraIds = input.initialPins.flatMap((pin) => {
        const coordinatorId = extractCoordinatorThreadId(pin.parentSessionId);
        return [pin.sessionId, ...(pin.acpSessionId ? [pin.acpSessionId] : []), ...(coordinatorId ? [coordinatorId] : [])];
    });
    const rollouts = findSessionRollouts(rolloutRoots(input.options.codexHome), input.options.id, [
        ...pinExtraIds,
        ...input.discoveredChildSessionIds
    ]);
    const window = input.taskScope === undefined ? undefined : { start: input.taskScope.startedAt, end: input.taskScope.endedAt };
    const threads = rollouts
        .map((file) => {
            const headId = input.options.includeItems && input.options.threadId !== undefined ? readHeadMeta(file)?.id : undefined;
            const shouldIncludeItems =
                input.options.includeItems &&
                (input.options.threadId === undefined || typeof headId !== "string" || headId === input.options.threadId);
            return traceThread(file, { items: shouldIncludeItems, window });
        })
        .filter((thread) => window === undefined || hasThreadActivity(thread));
    const seedIds = new Set<string>(input.initialSeeds);
    for (const thread of threads) {
        seedIds.add(thread.id);
        if (thread.sessionId) seedIds.add(thread.sessionId);
    }
    const acpPins = linkedAcpPinsForSession(seedIds, input.ledgerPins);
    const matchedPinIds = new Set<string>();
    for (const thread of threads) {
        const matchedPin = matchThreadAcpPin(thread, acpPins);
        if (matchedPin !== null && isExactThreadAcpPin(thread, matchedPin)) matchedPinIds.add(matchedPin.sessionId);
    }
    const standalonePins = acpPins.filter((pin) => !matchedPinIds.has(pin.sessionId));
    return { threads, acpPins, standalonePins };
}

/**
The delegated tasks and the peer requests of the scope.

A task's report answers for the task and the work attributable to it: the
descendants it delegated, and not the siblings it shares a coordinator with.
*/
function resolveDelegationScope(
    xacpxEvidence: SessionXacpxEvidence,
    taskScope: SessionDiagnosticsOptions["taskScope"]
): {
    readonly delegatedTasks: SessionXacpxEvidence["delegatedTasks"];
    readonly peerRequests: SessionXacpxEvidence["peerRequests"];
} {
    if (taskScope === undefined) {
        return { delegatedTasks: xacpxEvidence.delegatedTasks, peerRequests: xacpxEvidence.peerRequests };
    }
    return {
        delegatedTasks: xacpxEvidence.delegatedTasks.filter((task) => task.coordinatorSession === taskScope.workerSession),
        peerRequests: xacpxEvidence.peerRequests.filter((peer) => peer.coordinatorSession === taskScope.workerSession)
    };
}

/**
The window the router's log is read over: the window the report answers for,
so a task's report cannot carry the requests of the session's other work.
*/
function resolveRouterRange(
    stamps: readonly string[],
    taskScope: SessionDiagnosticsOptions["taskScope"]
): { readonly start: string; readonly end: string } | null {
    if (taskScope !== undefined) {
        return { start: shift(taskScope.startedAt, -5), end: shift(taskScope.endedAt ?? new Date().toISOString(), 60) };
    }
    if (stamps.length === 0) return null;
    return { start: shift(stamps[0]!, -5), end: shift(stamps.at(-1)!, 60) };
}

/**
The live runtime state and the efficiency summary.

They are facts about the machine rather than about one task, so a task's
report does not carry them.
*/
async function resolveMachineContext(
    options: SessionDiagnosticsOptions,
    taskScope: SessionDiagnosticsOptions["taskScope"]
): Promise<{
    readonly liveResult: Awaited<ReturnType<typeof collectLiveDiagnostics>>;
    readonly efficiency: SessionDiagnosticsReport["efficiency"];
}> {
    if (taskScope !== undefined) {
        return { liveResult: { live: null, status: null }, efficiency: null };
    }
    const liveResult = await collectLiveDiagnostics({
        codexHome: options.codexHome,
        offline: options.offline,
        ...(options.repoRoot !== undefined && { repoRoot: options.repoRoot }),
        ...(options.routerStatus !== undefined && {
            routerStatus: options.routerStatus
        })
    });
    const efficiency = options.includeEfficiency ? buildEfficiencySummary(options.codexHome, liveResult.status) : null;
    return { liveResult, efficiency };
}

/**
The session ids a report's scope owns directly, and the ones it owns only
through the work it delegated.
*/
function resolveScopeSessionIds(input: {
    readonly rootSessionId: string | null;
    readonly requestedId: string;
    readonly resolvedNativeParentId: string | null;
    readonly discoveredChildSessionIds: readonly string[];
    readonly delegatedTasks: SessionXacpxEvidence["delegatedTasks"];
}): {
    readonly directSessionIds: Set<string>;
    readonly delegatedSessionIds: readonly string[];
    readonly delegatedTaskIds: readonly string[];
} {
    const directSessionIds = new Set<string>();
    if (input.rootSessionId) directSessionIds.add(input.rootSessionId);
    directSessionIds.add(input.requestedId);
    if (input.resolvedNativeParentId) directSessionIds.add(input.resolvedNativeParentId);
    const delegatedSessionIdSet = new Set([
        ...input.discoveredChildSessionIds,
        ...input.delegatedTasks.map((task) => task.workerSession).filter((id): id is string => typeof id === "string" && id.length > 0)
    ]);
    return {
        directSessionIds,
        delegatedSessionIds: [...delegatedSessionIdSet.difference(directSessionIds)],
        delegatedTaskIds: input.delegatedTasks.map((task) => task.taskId)
    };
}

/**
The change attribution of the scope: the session's own work, or the task
window and the descendants it delegated.
*/
function queryScopedChangeAttribution(input: {
    readonly options: SessionDiagnosticsOptions;
    readonly taskScope: SessionDiagnosticsOptions["taskScope"];
    readonly rootSessionId: string | null;
    readonly directSessionIds: ReadonlySet<string>;
    readonly delegatedSessionIds: readonly string[];
    readonly delegatedTaskIds: readonly string[];
}): ReturnType<typeof queryChangeAttribution> {
    return queryChangeAttribution({
        codexHome: input.options.codexHome,
        ...(input.taskScope === undefined
            ? {
                  sessionId: input.rootSessionId ?? input.options.id,
                  directSessionIds: [...input.directSessionIds],
                  delegatedSessionIds: input.delegatedSessionIds,
                  delegatedTaskIds: input.delegatedTaskIds
              }
            : {
                  taskWindow: {
                      taskId: input.taskScope.taskId,
                      workerSession: input.taskScope.workerSession,
                      startedAt: input.taskScope.startedAt,
                      endedAt: input.taskScope.endedAt,
                      descendantSessionIds: input.delegatedSessionIds,
                      descendantTaskIds: input.delegatedTaskIds
                  }
              }),
        ...(input.options.changesLimit !== undefined && { limit: input.options.changesLimit }),
        ...(input.options.changesOffset !== undefined && { offset: input.options.changesOffset })
    });
}

/**
The session's lineage, its threads, and the coordinator records joined to it.

The rollout's own MCP call results name the tasks and peer requests the
session delegated, and a coordinator handle need not name the session, so the
lineage is resolved again with those ids once the threads are read. The second
pass may discover worker sessions whose rollouts belong to the report; the
thread traces it repeats are served from the summary cache.
*/
function resolveSessionLineage(
    options: SessionDiagnosticsOptions,
    ledgerPins: readonly AcpPinRecord[],
    chatgptBindings: readonly ChatgptWorkspaceBindingEvidence[]
): ResolvedLineageSeeds & ReturnType<typeof resolveSessionThreads> {
    const coordinatorEvidence = createCoordinatorEvidenceReader(options.codexHome);
    const resolveWith = (observedIds: ReadonlySet<string>) => {
        const lineage = resolveLineageSeeds(coordinatorEvidence, options.id, ledgerPins, chatgptBindings, observedIds);
        const sessionThreads = resolveSessionThreads({
            options,
            taskScope: options.taskScope,
            initialSeeds: lineage.initialSeeds,
            initialPins: lineage.initialPins,
            discoveredChildSessionIds: lineage.xacpxEvidence.discoveredChildSessionIds,
            ledgerPins
        });
        return { ...lineage, ...sessionThreads };
    };
    const first = resolveWith(new Set());
    const observedIds = observedDelegationIds(first.threads);
    const joinedIds = new Set([
        ...first.xacpxEvidence.delegatedTasks.map((task) => task.taskId),
        ...first.xacpxEvidence.peerRequests.map((peer) => peer.requestId)
    ]);
    return observedIds.isSubsetOf(joinedIds) ? first : resolveWith(observedIds);
}

export async function buildSessionDiagnosticsReport(options: SessionDiagnosticsOptions): Promise<SessionDiagnosticsReport> {
    const taskScope = options.taskScope;
    const evidence = resolveSessionEvidence(options);
    const { ledgerPins, resolvedNativeParentId, xacpxEvidence, threads, acpPins, standalonePins, delegatedTasks, peerRequests, rows } = evidence;
    const claimedRouterPins = new Set<string>();
    const router = [
        ...threads.map((thread) => {
            const pin = matchThreadAcpPin(thread, acpPins);
            if (pin === null || !isExactThreadAcpPin(thread, pin)) return summarizeRouter(thread, rows, options.includeEvents, pin);
            const isAlreadyClaimed = claimedRouterPins.has(pin.sessionId);
            claimedRouterPins.add(pin.sessionId);
            return summarizeRouter(thread, isAlreadyClaimed ? [] : rows, options.includeEvents, pin);
        }),
        ...standalonePins.map((pin) => summarizeRouterForPin(pin, rows, options.includeEvents))
    ];
    const { liveResult, efficiency } = await resolveMachineContext(options, taskScope);
    const { native, linkedGoals, linkedGoalsStatus, hasNativeChatgptEvidence, rootSessionId } = evidence;
    // A delegated task ran in a worker session, so its own evidence speaks
    // for the worker and never for the client that started the delegation.
    // The client of a task is the session that delegated it.
    const parentIdentity = taskScope === undefined ? null : resolveTaskParentIdentity(options, taskScope);
    const clientSurface = parentIdentity === null ? evidence.clientSurface : parentIdentity.clientSurface;
    const clientVersion = parentIdentity === null ? evidence.clientVersion : parentIdentity.clientVersion;
    const nativeTranscript = readNativeTranscript(options, native, ledgerPins, threads);
    const invocationEvidence = readNativeInvocationEvidence(options, native, ledgerPins, threads);
    const nativeSession = serializeNativeSession(native, nativeTranscript, invocationEvidence);

    const allEvents = sessionRouterEvents(threads, standalonePins, acpPins, rows);
    const events = options.threadId ? allEvents.filter((event) => event.thread === options.threadId) : allEvents;
    const allItems: SessionThreadItem[] = threads.flatMap((thread) => (thread.items ?? []).map((item) => ({ ...item, threadId: thread.id })));
    const items = options.threadId ? allItems.filter((item) => item.threadId === options.threadId) : allItems;
    // Items are published solely through the bounded `itemsPage` slice; omit
    // the full per-thread item arrays so large sessions stay bounded on the wire.
    const reportThreads = threads.map((thread) => {
        if (thread.items === undefined) return thread;
        const { items: _omitted, ...summary } = thread;
        return summary;
    });

    const { directSessionIds, delegatedSessionIds, delegatedTaskIds } = resolveScopeSessionIds({
        rootSessionId,
        requestedId: options.id,
        resolvedNativeParentId,
        discoveredChildSessionIds: xacpxEvidence.discoveredChildSessionIds,
        delegatedTasks
    });

    const changeAttribution = queryScopedChangeAttribution({
        options,
        taskScope,
        rootSessionId,
        directSessionIds,
        delegatedSessionIds,
        delegatedTaskIds
    });

    const hasChangeAttribution = changeAttribution.inclusive.commits > 0 || changeAttribution.inclusive.mutationEvents > 0;

    return {
        schema: SESSION_DIAGNOSTICS_SCHEMA,
        found:
            threads.length > 0 ||
            native !== undefined ||
            acpPins.length > 0 ||
            delegatedTasks.length > 0 ||
            peerRequests.length > 0 ||
            hasNativeChatgptEvidence ||
            hasChangeAttribution,
        requestedId: options.id,
        rootSessionId,
        clientSurface,
        ...(clientVersion && { clientVersion }),
        scope: resolveReportScope(options, taskScope),
        ...(nativeSession && { nativeSession }),
        ...(acpPins.length > 0 && { acpPins }),
        ...(delegatedTasks.length > 0 && { delegatedTasks }),
        ...(peerRequests.length > 0 && { peerRequests }),
        ...(linkedGoals.length > 0 && { linkedGoals }),
        ...(linkedGoalsStatus && { linkedGoalsStatus }),
        changeAttribution,
        delegation: summarizeDelegation(threads, coordinatorDelegationRecords(delegatedTasks, peerRequests)),
        threads: reportThreads,
        router,
        logs: taskScope === undefined ? readLogSummaries(options.codexHome) : [],
        live: liveResult.live,
        efficiency,
        aggregates: computeAggregates(threads, router, native === undefined ? undefined : nativeTranscript),
        eventsPage: options.includeEvents
            ? paginate(events, options.eventsLimit, options.eventsOffset)
            : {
                  items: [],
                  total: 0,
                  limit: options.eventsLimit,
                  offset: options.eventsOffset,
                  hasMore: false
              },
        itemsPage: options.includeItems
            ? paginate(items, options.itemsLimit, options.itemsOffset)
            : {
                  items: [],
                  total: 0,
                  limit: options.itemsLimit,
                  offset: options.itemsOffset,
                  hasMore: false
              }
    };
}
