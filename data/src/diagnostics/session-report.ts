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
    compareStrings,
    extractCoordinatorThreadId,
    type NativeObservedTurn,
    nativeSessionHostId,
    type NativeTranscriptEvidence,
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
    type SessionThreadTrace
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
import { readRouterEvents, routerEventsForPin, routerEventsForThread, shift, summarizeRouter, summarizeRouterForPin } from "./router-events.ts";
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
*/
export function computeAggregates(threads: readonly SessionThreadTrace[], router: readonly SessionRouterSummary[]): SessionDiagnosticsAggregates {
    const efficiencies = threads.flatMap((thread) => (thread.efficiency ? [thread.efficiency] : []));
    const tokens = tokenAndCompactionTotals(efficiencies);
    return {
        threadCount: threads.length,
        ...tokens,
        cacheHitPct: tokens.inputTokens > 0 ? round1((tokens.cachedInputTokens / tokens.inputTokens) * 100) : null,
        reasoningPct: tokens.outputTokens > 0 ? round1((tokens.reasoningOutputTokens / tokens.outputTokens) * 100) : null,
        ...promptTotals(efficiencies.map((efficiency) => efficiency.prompt)),
        ...threadActivityTotals(threads),
        ...routerTotals(router)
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
    const observedNative =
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

function resolveRootIdentity(input: {
    readonly native: ResolvedNativeContext["native"];
    readonly hasNativeChatgptEvidence: boolean;
    readonly resolvedNativeParentId: string | null;
    readonly threads: readonly SessionThreadTrace[];
    readonly acpPins: readonly AcpPinRecord[];
    readonly chatgptBindings: readonly ChatgptWorkspaceBindingEvidence[];
}): {
    readonly rootSessionId: string | null;
    readonly clientSurface: SessionDiagnosticsReport["clientSurface"];
} {
    const confirmedNativeParentId = input.hasNativeChatgptEvidence ? input.resolvedNativeParentId : null;
    const pinRootId =
        confirmedNativeParentId ??
        input.acpPins.map((pin) => extractCoordinatorThreadId(pin.parentSessionId)).find((id): id is string => id !== null) ??
        input.acpPins[0]?.sessionId ??
        null;
    const childPinThreadIds = new Set(
        input.acpPins
            .filter(
                (pin) =>
                    extractCoordinatorThreadId(pin.parentSessionId) !== null ||
                    nativeChatgptSessionForCoordinator(pin.parentSessionId, input.chatgptBindings) !== null
            )
            .flatMap((pin) => (pin.acpSessionId ? [pin.sessionId, pin.acpSessionId] : [pin.sessionId]))
    );
    const rootThread =
        input.threads.find((thread) => thread.parentId === null && !childPinThreadIds.has(thread.id)) ??
        input.threads.find((thread) => thread.parentId === null);
    const rootSessionId =
        input.native?.id ?? confirmedNativeParentId ?? rootThread?.sessionId ?? rootThread?.id ?? input.threads[0]?.sessionId ?? pinRootId;
    const clientSurface = input.native?.clientSurface ?? (input.hasNativeChatgptEvidence ? "chatgpt" : (rootThread?.clientSurface ?? null));
    return { rootSessionId, clientSurface };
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
    transcript: NativeTranscriptEvidence | null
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
        workspace: native.workspace,
        ...(native.workspaceBindingObserved && { workspaceBindingObserved: true }),
        ...(native.workspaceHistory && native.workspaceHistory.length > 0 && { workspaceHistory: native.workspaceHistory }),
        ...(native.observedTurnsStatus !== undefined && { observedTurnsStatus: native.observedTurnsStatus }),
        ...(native.observedTurns !== undefined && { observedTurns: native.observedTurns }),
        ...(transcript !== null && { transcript })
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
    const { rootSessionId, clientSurface } = resolveRootIdentity({
        native,
        hasNativeChatgptEvidence,
        resolvedNativeParentId,
        threads,
        acpPins,
        chatgptBindings
    });
    const nativeSession = serializeNativeSession(native, readNativeTranscript(options, native, ledgerPins, threads));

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
        aggregates: computeAggregates(threads, router),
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
