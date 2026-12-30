/**
The cross-session fleet scan.

One session's report answers "what happened to this session". The fleet scan
answers the question an operator actually has when several sessions look
wrong: "which sessions look wrong, and why". It reads the rotated router
logs once and then walks the newest sessions, so the whole fleet costs one
pass over the logs rather than one pass per session.
*/

import {
    classifyToolFailure,
    compareStrings,
    type FleetDelegationTotals,
    type FleetScanTotals,
    type FleetSessionRow,
    nativeSessionHostId,
    type RecentSessionSummary,
    SESSION_FLEET_SCAN_SCHEMA,
    type SessionDelegationSummary,
    type SessionDelegationTask,
    type SessionFleetScanResponse,
    type SessionNativeUsageAggregate,
    type SessionRouterSummary,
    type SessionThreadTrace,
    summarizeFleetNativeUsageTotals,
    summarizeNativeTranscriptUsageAggregate,
    type ToolFailureCategory
} from "@simulatorlife/autodev-core";

import { isExactThreadAcpPin, matchThreadAcpPin, readAcpPinLedger } from "./acp-pins.ts";
import { readChatgptWorkspaceBindings } from "./chatgpt-bindings.ts";
import { isClaudeTranscriptSessionId } from "./claude-native-transcript.ts";
import { readClaudeNativeTranscript } from "./claude-native-transcript-file.ts";
import { coordinatorDelegationRecords, observedDelegationIds, summarizeDelegation } from "./delegation.ts";
import type { MutableFleetRow } from "./mutable-session-types.ts";
import { listRecentSessionsResponse, readHeadMeta, rolloutFiles, rolloutRoots } from "./rollout-discovery.ts";
import { readRouterEvents, shift, summarizeRouter, summarizeRouterForPin } from "./router-events.ts";
import { resolveLineageSeeds } from "./session-lineage.ts";
import { traceThread } from "./thread-tracer.ts";
import { createCoordinatorEvidenceReader } from "./xacpx-evidence.ts";

const COLLATOR = new Intl.Collator();
const PRETOOLUSE_MARKER = "Command blocked by PreToolUse hook:";
const PRETOOLUSE_HINT_SUFFIX_REGEX = /[ \t]+(?:Work from|Use |Delegate |Call |Allowed:|Tip:)/u;
const REASON_LIMIT = 10;

function round1(value: number): number {
    return Math.round(value * 10) / 10;
}

/**
The policy reason behind a `PreToolUse` block, without the trailing hint.
*/
export function extractPreToolUseReason(detail: string): string | null {
    const markerIndex = detail.indexOf(PRETOOLUSE_MARKER);
    if (markerIndex === -1) return null;
    const afterMarker = detail.slice(markerIndex + PRETOOLUSE_MARKER.length).trimStart();
    const newlineIndex = afterMarker.indexOf("\n");
    const reasonLine = newlineIndex === -1 ? afterMarker : afterMarker.slice(0, newlineIndex);
    const suffixAt = reasonLine.search(PRETOOLUSE_HINT_SUFFIX_REGEX);
    const clipped = suffixAt === -1 ? reasonLine : reasonLine.slice(0, suffixAt);
    const trimmed = clipped.trim();
    return trimmed.length > 0 ? trimmed : null;
}

/**
The rollouts of the selected sessions, grouped by the session they own.
*/
function rolloutsForSelectedSessions(codexHome: string, selectedIds: Set<string>): Map<string, string[]> {
    const grouped = new Map<string, string[]>();
    const files = rolloutRoots(codexHome)
        .flatMap((root) => rolloutFiles(root))
        .sort((a, b) => COLLATOR.compare(pathBasename(b), pathBasename(a)));
    for (const file of files) {
        const meta = readHeadMeta(file);
        if (!meta) continue;
        const owner =
            typeof meta.session_id === "string" && selectedIds.has(meta.session_id)
                ? meta.session_id
                : typeof meta.id === "string" && selectedIds.has(meta.id)
                  ? meta.id
                  : typeof meta.parent_thread_id === "string" && selectedIds.has(meta.parent_thread_id)
                    ? meta.parent_thread_id
                    : null;
        if (!owner) continue;
        const list = grouped.get(owner) ?? [];
        list.push(file);
        grouped.set(owner, list);
    }
    return grouped;
}

/**
The last path segment, without the filesystem.
*/
function pathBasename(value: string): string {
    const index = value.lastIndexOf("/");
    return index === -1 ? value : value.slice(index + 1);
}

interface SessionFleetAccumulator {
    row: MutableFleetRow;
    failureCounts: Map<ToolFailureCategory, number>;
    hasTokenEvidence: boolean;
    hasRouterEvidence: boolean;
    nativeUsage?: SessionNativeUsageAggregate | undefined;
}

/**
The fleet totals while they are being accumulated.

The published `FleetScanTotals` is immutable, so the running totals are a
separate mutable shape that is frozen once the scan is done.
*/
interface MutableFleetTotals {
    sessions: number;
    rolloutSessionsObserved: number;
    tokenSessionsObserved: number;
    routerSessionsObserved: number;
    threads: number;
    totalTokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    cacheDrops: number;
    compactions: number;
    toolFailuresByCategory: Record<string, number>;
}

function accumulateFleetThread(
    thread: SessionThreadTrace,
    accumulator: SessionFleetAccumulator,
    totals: MutableFleetTotals,
    preToolReasons: Map<string, number>
): void {
    const efficiency = thread.efficiency;
    if (efficiency) {
        if (efficiency.tokens.observed) {
            accumulator.hasTokenEvidence = true;
            accumulator.row.totalTokens += efficiency.tokens.totalTokens;
            accumulator.row.inputTokens += efficiency.tokens.inputTokens;
            accumulator.row.cachedInputTokens += efficiency.tokens.cachedInputTokens;
            accumulator.row.cacheDrops += efficiency.tokens.cacheDrops;
            totals.totalTokens += efficiency.tokens.totalTokens;
            totals.inputTokens += efficiency.tokens.inputTokens;
            totals.cachedInputTokens += efficiency.tokens.cachedInputTokens;
            totals.cacheDrops += efficiency.tokens.cacheDrops;
        }
        accumulator.row.compactions += efficiency.compaction.count;
        if (efficiency.prompt.skillsLoaded > accumulator.row.maxSkillsLoaded) accumulator.row.maxSkillsLoaded = efficiency.prompt.skillsLoaded;
        totals.compactions += efficiency.compaction.count;
    }
    for (const failure of thread.toolFailures) {
        accumulator.row.toolFailures += 1;
        const category = failure.category ?? classifyToolFailure(failure.detail, failure.input);
        accumulator.failureCounts.set(category, (accumulator.failureCounts.get(category) ?? 0) + 1);
        totals.toolFailuresByCategory[category] = (totals.toolFailuresByCategory[category] ?? 0) + 1;
        if (category !== "pretooluse-hook") continue;
        accumulator.row.preToolUseBlocks += 1;
        const reason = extractPreToolUseReason(failure.detail) ?? failure.detail;
        preToolReasons.set(reason, (preToolReasons.get(reason) ?? 0) + 1);
    }
}

function accumulateFleetRouter(router: SessionRouterSummary, accumulator: SessionFleetAccumulator, skippedReasons: Map<string, number>): void {
    if (!router.events?.length) return;
    accumulator.hasRouterEvidence = true;
    accumulator.row.routerRequests += router.requests;
    accumulator.row.routerFailures += router.failures.length;
    for (const [provider, stats] of Object.entries(router.byProvider)) {
        accumulator.row.providers[provider] = (accumulator.row.providers[provider] ?? 0) + stats.requests;
    }
    const skippedEntries = router.skipped ?? [];
    for (const skipped of skippedEntries) {
        const key = `${skipped.provider ?? "?"}:${skipped.reason}`;
        accumulator.row.routerSkipped[key] = (accumulator.row.routerSkipped[key] ?? 0) + 1;
        skippedReasons.set(key, (skippedReasons.get(key) ?? 0) + 1);
    }
}

/**
Call totals require root rollout coverage. Coordinator task records are independently
observable, and the same task may be present in more than one selected session.
*/
type MutableDelegationCounts = {
    -readonly [K in Exclude<keyof FleetDelegationTotals, "tasksByStatus" | "failedTasksByKind" | "delegatedTasks">]: number;
};

function accumulateFleetDelegation(
    totals: MutableDelegationCounts,
    knownTasks: Map<string, SessionDelegationTask>,
    delegation: SessionDelegationSummary
): void {
    if (delegation.coverage === "observed") {
        totals.sessionsObserved += 1;
        if ((delegation.delegationCalls ?? 0) > 0) totals.sessionsDelegating += 1;
        totals.delegationCalls += delegation.delegationCalls ?? 0;
        totals.taskWatchCalls += delegation.taskWatchCalls ?? 0;
        totals.orchestratorMcpCalls += delegation.orchestratorMcpCalls ?? 0;
        totals.inlineMcpCalls += delegation.inlineMcpCalls ?? 0;
    }
    for (const task of delegation.tasks) {
        const key = `${task.kind}:${task.id}`;
        const known = knownTasks.get(key);
        if (known === undefined || (known.statusSource !== "coordinator" && task.statusSource === "coordinator")) knownTasks.set(key, task);
    }
}

function publishDelegationTotals(totals: MutableDelegationCounts, knownTasks: ReadonlyMap<string, SessionDelegationTask>): FleetDelegationTotals {
    const tasksByStatus: Record<string, number> = {};
    const failedTasksByKind: Record<string, number> = {};
    for (const task of knownTasks.values()) {
        const status = task.status ?? "unknown";
        tasksByStatus[status] = (tasksByStatus[status] ?? 0) + 1;
        if (status !== "failed") continue;
        const kind = task.failureKind ?? "unknown";
        failedTasksByKind[kind] = (failedTasksByKind[kind] ?? 0) + 1;
    }
    const hasObserved = totals.sessionsObserved > 0;
    return {
        sessionsObserved: totals.sessionsObserved,
        sessionsDelegating: hasObserved ? totals.sessionsDelegating : null,
        delegationCalls: hasObserved ? totals.delegationCalls : null,
        taskWatchCalls: hasObserved ? totals.taskWatchCalls : null,
        orchestratorMcpCalls: hasObserved ? totals.orchestratorMcpCalls : null,
        inlineMcpCalls: hasObserved ? totals.inlineMcpCalls : null,
        delegatedTasks: knownTasks.size,
        tasksByStatus,
        failedTasksByKind
    };
}

function publishSessionRow({ row, failureCounts, hasTokenEvidence, hasRouterEvidence, nativeUsage }: SessionFleetAccumulator): FleetSessionRow {
    const hasRollout = row.rolloutCoverage === "observed";
    const topFailure = failureCounts
        .entries()
        .toArray()
        .sort((a, b) => b[1] - a[1])[0];
    return {
        ...row,
        threads: hasRollout ? row.threads : null,
        totalTokens: hasTokenEvidence ? row.totalTokens : null,
        inputTokens: hasTokenEvidence ? row.inputTokens : null,
        cachedInputTokens: hasTokenEvidence ? row.cachedInputTokens : null,
        cacheHitPct: hasTokenEvidence && row.inputTokens > 0 ? round1((row.cachedInputTokens / row.inputTokens) * 100) : null,
        cacheDrops: hasTokenEvidence ? row.cacheDrops : null,
        compactions: hasRollout ? row.compactions : null,
        maxSkillsLoaded: hasRollout ? row.maxSkillsLoaded : null,
        toolFailures: hasRollout ? row.toolFailures : null,
        preToolUseBlocks: hasRollout ? row.preToolUseBlocks : null,
        topFailureCategory: topFailure?.[0] ?? null,
        routerRequests: hasRouterEvidence ? row.routerRequests : null,
        routerFailures: hasRouterEvidence ? row.routerFailures : null,
        routerSkipped: hasRouterEvidence ? row.routerSkipped : null,
        providers: hasRouterEvidence ? row.providers : null,
        ...(nativeUsage !== undefined && { nativeUsage })
    };
}

/**
How the fleet scan should read.
*/
export interface FleetScanOptions {
    readonly codexHome: string;
    readonly routerLog: string;
    readonly limit: number;
    /**
    Trusted Runtime-derived standard Claude project root; never query-controlled.
    */
    readonly claudeProjectsRoot?: string | undefined;
}

function lineageStamps(lineage: ReturnType<typeof resolveLineageSeeds>): string[] {
    return [
        ...lineage.initialPins.flatMap((pin) => [pin.createdAt, pin.updatedAt, pin.closedAt]),
        ...lineage.xacpxEvidence.delegatedTasks.flatMap((task) => [task.createdAt, task.updatedAt])
    ].filter((stamp): stamp is string => stamp !== null);
}

/**
Read only the selected cohort's rollouts, and collect authoritative native
lineage before opening the common Router-event time window.
*/
function prepareFleetEvidence(options: FleetScanOptions) {
    const recent = listRecentSessionsResponse(rolloutRoots(options.codexHome), options.limit, options.routerLog, options.codexHome).sessions;
    const ledgerPins = readAcpPinLedger(options.codexHome);
    const coordinatorEvidence = createCoordinatorEvidenceReader(options.codexHome);
    const chatgptBindings = readChatgptWorkspaceBindings(options.codexHome);
    const bySession = rolloutsForSelectedSessions(options.codexHome, new Set(recent.map((session) => session.id)));
    const tracedBySession = new Map<string, SessionThreadTrace[]>();
    const tracedThreadIds = new Set<string>();
    const nativeLineages = new Map<string, ReturnType<typeof resolveLineageSeeds>>();
    const matchedPinIds = new Set<string>();
    const claimedRouterPins = new Set<string>();
    const stamps: string[] = [];
    let totalThreads = 0;

    for (const session of recent) {
        const traces = (bySession.get(session.id) ?? []).map((file) => traceThread(file, { items: false }));
        tracedBySession.set(session.id, traces);
        totalThreads += traces.length;
        for (const trace of traces) {
            tracedThreadIds.add(trace.id);
            if (trace.sessionId) tracedThreadIds.add(trace.sessionId);
            if (trace.start) stamps.push(trace.start);
            if (trace.end) stamps.push(trace.end);
            const matched = matchThreadAcpPin(trace, ledgerPins);
            if (matched !== null && isExactThreadAcpPin(trace, matched)) matchedPinIds.add(matched.sessionId);
        }
        if (!session.id.startsWith("native:")) continue;
        const lineage = resolveLineageSeeds(coordinatorEvidence, session.id, ledgerPins, chatgptBindings, observedDelegationIds(traces));
        nativeLineages.set(session.id, lineage);
        stamps.push(...lineageStamps(lineage));
    }
    // The stamps are fixed-width ISO instants, so code-unit order is
    // chronological order.
    const instants = stamps.filter((stamp) => Number.isFinite(Date.parse(stamp))).sort(compareStrings);
    const rows = instants.length > 0 ? readRouterEvents(options.routerLog, shift(instants[0]!, -5), shift(instants.at(-1)!, 60)) : [];

    return {
        recent,
        ledgerPins,
        coordinatorEvidence,
        tracedBySession,
        tracedThreadIds,
        nativeLineages,
        matchedPinIds,
        claimedRouterPins,
        rows,
        totalThreads,
        claudeProjectsRoot: options.claudeProjectsRoot
    };
}

type FleetEvidence = ReturnType<typeof prepareFleetEvidence>;

interface FleetAggregation {
    readonly totals: MutableFleetTotals;
    readonly preToolReasons: Map<string, number>;
    readonly skippedReasons: Map<string, number>;
    readonly delegationTotals: MutableDelegationCounts;
    readonly knownTasks: Map<string, SessionDelegationTask>;
    readonly nativeUsageRows: SessionNativeUsageAggregate[];
}

function createFleetAggregation({ recent, totalThreads }: FleetEvidence): FleetAggregation {
    const totals: MutableFleetTotals = {
        sessions: recent.length,
        rolloutSessionsObserved: 0,
        tokenSessionsObserved: 0,
        routerSessionsObserved: 0,
        threads: totalThreads,
        totalTokens: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheDrops: 0,
        compactions: 0,
        toolFailuresByCategory: {}
    };
    const preToolReasons = new Map<string, number>();
    const skippedReasons = new Map<string, number>();
    const delegationTotals: MutableDelegationCounts = {
        sessionsObserved: 0,
        sessionsDelegating: 0,
        delegationCalls: 0,
        taskWatchCalls: 0,
        orchestratorMcpCalls: 0,
        inlineMcpCalls: 0
    };
    const knownTasks = new Map<string, SessionDelegationTask>();
    return { totals, preToolReasons, skippedReasons, delegationTotals, knownTasks, nativeUsageRows: [] };
}

function readFleetNativeUsage(
    session: RecentSessionSummary,
    traces: readonly SessionThreadTrace[],
    { ledgerPins, tracedThreadIds, claudeProjectsRoot }: FleetEvidence
): SessionNativeUsageAggregate | null {
    if (claudeProjectsRoot === undefined || traces.length > 0 || session.clientSurface !== "claude_code") return null;
    const hostId = nativeSessionHostId(session.id);
    if (hostId === null || !isClaudeTranscriptSessionId(hostId)) return null;
    const isMatch = (id: string | null) => id === hostId || id === session.id;
    if (
        tracedThreadIds.has(hostId) ||
        tracedThreadIds.has(session.id) ||
        ledgerPins.some((pin) => isMatch(pin.sessionId) || isMatch(pin.acpSessionId))
    ) {
        return null;
    }
    const aggregate = summarizeNativeTranscriptUsageAggregate(readClaudeNativeTranscript(claudeProjectsRoot, hostId));
    return aggregate.coverage === "unavailable" ? null : aggregate;
}

function scanFleetSession(
    session: RecentSessionSummary,
    evidence: FleetEvidence,
    { totals, preToolReasons, skippedReasons, delegationTotals, knownTasks, nativeUsageRows }: FleetAggregation
): FleetSessionRow {
    const { ledgerPins, coordinatorEvidence, tracedBySession, nativeLineages, matchedPinIds, claimedRouterPins, rows } = evidence;
    const traces = tracedBySession.get(session.id) ?? [];
    const rootTrace = traces.find((trace) => trace.parentId === null);
    const lineage = nativeLineages.get(session.id);
    const joined = lineage?.xacpxEvidence ?? coordinatorEvidence.byIds(observedDelegationIds(traces));
    const delegation = summarizeDelegation(traces, coordinatorDelegationRecords(joined.delegatedTasks, joined.peerRequests));
    accumulateFleetDelegation(delegationTotals, knownTasks, delegation);
    const accumulator: SessionFleetAccumulator = {
        failureCounts: new Map(),
        hasTokenEvidence: false,
        hasRouterEvidence: false,
        row: {
            id: session.id,
            started: session.started,
            lastWrite: session.lastWrite,
            cwd: session.cwd,
            clientSurface: rootTrace?.clientSurface ?? session.clientSurface,
            rolloutCoverage: traces.length > 0 ? "observed" : "not_covered",
            threads: traces.length,
            totalTokens: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheHitPct: null,
            cacheDrops: 0,
            compactions: 0,
            maxSkillsLoaded: 0,
            toolFailures: 0,
            preToolUseBlocks: 0,
            topFailureCategory: null,
            routerRequests: 0,
            routerFailures: 0,
            routerSkipped: {},
            providers: {},
            delegation
        }
    };
    for (const trace of traces) {
        accumulateFleetThread(trace, accumulator, totals, preToolReasons);
        const pin = matchThreadAcpPin(trace, ledgerPins);
        if (pin !== null && isExactThreadAcpPin(trace, pin)) {
            if (claimedRouterPins.has(pin.sessionId)) continue;
            claimedRouterPins.add(pin.sessionId);
        }
        accumulateFleetRouter(summarizeRouter(trace, rows, true, pin), accumulator, skippedReasons);
    }
    // A retained native child pin may supply exact Router events without any root rollout.
    // Do not count a pin already attributed to a selected rollout or another selected owner.
    const nativePins = lineage?.initialPins ?? [];
    for (const pin of nativePins) {
        if (matchedPinIds.has(pin.sessionId) || claimedRouterPins.has(pin.sessionId)) continue;
        claimedRouterPins.add(pin.sessionId);
        accumulateFleetRouter(summarizeRouterForPin(pin, rows, true), accumulator, skippedReasons);
    }
    const nativeUsage = readFleetNativeUsage(session, traces, evidence);
    if (nativeUsage !== null) {
        accumulator.nativeUsage = nativeUsage;
        nativeUsageRows.push(nativeUsage);
    }
    if (traces.length > 0) totals.rolloutSessionsObserved += 1;
    if (accumulator.hasTokenEvidence) totals.tokenSessionsObserved += 1;
    if (accumulator.hasRouterEvidence) totals.routerSessionsObserved += 1;
    return publishSessionRow(accumulator);
}

function publishFleetTotals({
    totals,
    preToolReasons,
    skippedReasons,
    delegationTotals,
    knownTasks,
    nativeUsageRows
}: FleetAggregation): FleetScanTotals {
    const hasRollouts = totals.rolloutSessionsObserved > 0;
    const hasTokens = totals.tokenSessionsObserved > 0;
    const nativeUsage = nativeUsageRows.length > 0 ? summarizeFleetNativeUsageTotals(nativeUsageRows) : undefined;
    return {
        sessions: totals.sessions,
        rolloutSessionsObserved: totals.rolloutSessionsObserved,
        tokenSessionsObserved: totals.tokenSessionsObserved,
        routerSessionsObserved: totals.routerSessionsObserved,
        threads: hasRollouts ? totals.threads : null,
        totalTokens: hasTokens ? totals.totalTokens : null,
        inputTokens: hasTokens ? totals.inputTokens : null,
        cachedInputTokens: hasTokens ? totals.cachedInputTokens : null,
        cacheHitPct: hasTokens && totals.inputTokens > 0 ? round1((totals.cachedInputTokens / totals.inputTokens) * 100) : null,
        cacheDrops: hasTokens ? totals.cacheDrops : null,
        compactions: hasRollouts ? totals.compactions : null,
        toolFailuresByCategory: hasRollouts ? totals.toolFailuresByCategory : null,
        preToolUseReasons: hasRollouts
            ? [...preToolReasons]
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, REASON_LIMIT)
                  .map(([reason, count]) => ({ reason, count }))
            : null,
        routerSkippedByReason:
            totals.routerSessionsObserved > 0
                ? [...skippedReasons]
                      .sort((a, b) => b[1] - a[1])
                      .slice(0, REASON_LIMIT)
                      .map(([key, count]) => ({ key, count }))
                : null,
        delegation: publishDelegationTotals(delegationTotals, knownTasks),
        ...(nativeUsage !== undefined && (nativeUsage.sessionsObserved > 0 || nativeUsage.sessionsPartial > 0) && { nativeUsage })
    };
}

/**
Summarize exactly the newest bounded session cohort.
*/
export function scanRecentSessions(options: FleetScanOptions): SessionFleetScanResponse {
    const evidence = prepareFleetEvidence(options);
    const aggregation = createFleetAggregation(evidence);
    const sessions = evidence.recent.map((session) => scanFleetSession(session, evidence, aggregation));
    return { schema: SESSION_FLEET_SCAN_SCHEMA, limit: options.limit, sessions, totals: publishFleetTotals(aggregation) };
}
