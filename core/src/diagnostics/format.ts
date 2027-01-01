/**
The text rendering of the session diagnostics.

The same report is rendered by the Control API's `?format=text` response.
The repository-only AutoDev MCP and `autodev operations` read
the API's canonical JSON report; it does not add another renderer. When the CLI
and HTTP response each formatted their own copy, they described the same
session differently -- which is exactly the drift this module removes.

Everything here is pure: no clock, no filesystem, no network. The engine that
produces the report lives in `@simulatorlife/autodev-data/diagnostics`.
*/

import type { SessionChangeAttributionReport } from "./change-attribution.ts";
import { clientVersionLabel, clientVersionSourceLabel, hasClientVersionChannel, isClientOwnBuild } from "./client-surface.ts";
import type { NativeInvocationEvidence, NativeTranscriptTurnsEvidence, NativeTurnSegment, SessionNativeUsageAggregate } from "./native-transcript.ts";
import {
    classifyToolFailure,
    type FleetSessionRow,
    type HookDenialSummary,
    type SessionDelegationSummary,
    type SessionDiagnosticsReport,
    type SessionEfficiencySummary,
    type SessionFleetScanResponse,
    type SessionLiveReport,
    type SessionRecentListResponse,
    type SessionRouterEventRow,
    type SessionRouterSkippedEvent,
    type SessionRouterSummary,
    type SessionThreadEfficiency,
    type SessionThreadItem,
    type SessionThreadPromptOverhead,
    type SessionThreadTrace,
    type SessionToolFailure,
    type ToolFailureCategory
} from "./types.ts";

/**
What the text rendering includes.
*/
export interface SessionDiagnosticsTextOptions {
    /**
  Include the failing tool calls' details.
  */
    readonly failures?: boolean;
    /**
  Include every failing tool call, not the first few per category.
  */
    readonly allFailures?: boolean;
    /**
  Include the token, compaction and prompt-overhead lines.
  */
    readonly efficiency?: boolean;
    /**
  Include the paginated rollout items.
  */
    readonly items?: boolean;
    /**
  Include the paginated router events.
  */
    readonly events?: boolean;
}

const EXCERPT = 160;
const FAILURE_PREVIEW_INPUT_EXCERPT = 180;
const FAILURE_CAP_PER_CATEGORY = 2;
const BYTES_PER_MIB = 1_048_576;
const INDENT = " ".repeat(3);
const DASH = "-";
const SKILL_READ_PREVIEW_LIMIT = 8;
const TRAILING_SEPARATORS_REGEX = /[\\/]+$/u;
const QUESTION = "?";
const PERCENT = "%";
const THREAD_HEADING = "== thread ";
const LIVE_HEADING = "== live now";
const EFFICIENCY_HEADING = "== efficiency & persisted router state";
const LOG_HEADING = "== log freshness (the log files the diagnostics read, newest first)";

/**
The last path segment of a path, without the filesystem.

The fleet scan renders a workspace as its directory name. The Console and the
CLI both need that name, and the Core layer cannot read the filesystem, so
the one segment is taken from the string.
*/
function lastSegment(value: string | null): string {
    if (value === null || value === "") return DASH;
    const normalized = value.replace(TRAILING_SEPARATORS_REGEX, "");
    const index = normalized.lastIndexOf("/");
    return index === -1 ? normalized : normalized.slice(index + 1);
}

function excerpt(value: unknown, maxLength = EXCERPT): string {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
    const flat = text.replaceAll(/\s+/gu, " ").trim();
    return flat.length > maxLength ? `${flat.slice(0, maxLength)}…` : flat;
}

function formatCompactNumber(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
    return String(value);
}

function formatBytes(bytes: number): string {
    if (bytes >= BYTES_PER_MIB) return `${(bytes / BYTES_PER_MIB).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
}

function countBy(entries: Iterable<readonly [string, number]>): Map<string, number> {
    const counts = new Map<string, number>();
    for (const [key, count] of entries) counts.set(key, (counts.get(key) ?? 0) + count);
    return counts;
}

function topCounts(counts: Map<string, number>): string {
    return [...counts]
        .sort((a, b) => b[1] - a[1])
        .map(([key, count]) => `${key}=${count}`)
        .join(" ");
}

function renderSkippedRouterSummary(skipped: readonly SessionRouterSkippedEvent[]): string {
    const counts = countBy(skipped.map((entry) => [`${entry.provider ?? QUESTION}:${entry.reason}`, 1]));
    const summary = counts
        .entries()
        .toArray()
        .sort((a, b) => b[1] - a[1])
        .map(([key, count]) => `${key}=${count}`)
        .join(", ");
    const first = skipped[0]!;
    return `${INDENT}ROUTER SKIPPED ${skipped.length} (${summary}) first=${first.at.slice(11, 23)} ${first.requestId.slice(0, 8)}`;
}

function renderRouterRetries(router: SessionRouterSummary): string | null {
    const parts: string[] = [];
    if (router.retries) parts.push(`retries=${router.retries}`);
    if (router.transportErrors) parts.push(`transport_errors=${router.transportErrors}`);
    if (router.exhaustionWaits) {
        parts.push(`exhaustion_waits=${router.exhaustionWaits.count} (${Math.round(router.exhaustionWaits.totalMs / 1000)}s)`);
    }
    return parts.length > 0 ? `${INDENT}ROUTER RETRIES ${parts.join(" ")}` : null;
}

function renderRouterEventLine(event: SessionRouterEventRow): string {
    const reasonPart = event.reason && event.reason !== event.failureClass ? ` reason=${event.reason}` : "";
    const errorPart = event.errorCode ? ` err=${event.errorCode}` : "";
    const elapsedPart = event.elapsedMs === null ? "" : ` ${event.elapsedMs}ms`;
    const toolsPart = event.phase === "result" ? ` tools=${event.toolCalls ?? 0}` : "";
    return (
        `${INDENT}${event.at.slice(11, 23)} ${event.requestId.slice(0, 8)} ${event.phase} ${event.provider ?? DASH}/${event.model ?? DASH}` +
        `${event.outcome ? ` ${event.outcome}` : ""}${event.status ? ` ${event.status}` : ""}${event.failureClass ? ` ${event.failureClass}` : ""}` +
        `${reasonPart}${errorPart}${elapsedPart}${toolsPart}`
    );
}

function renderRouterFailureLine(failure: SessionRouterSummary["failures"][number]): string {
    const reasonSuffix = failure.spawnFailureReason && failure.spawnFailureReason !== failure.failureClass ? ` (${failure.spawnFailureReason})` : "";
    return `${INDENT}ROUTER FAILURE ${failure.at.slice(11, 23)} ${failure.requestId.slice(0, 8)} ${failure.provider ?? DASH} ${failure.status ?? DASH} ${failure.failureClass ?? DASH}${reasonSuffix} ${failure.elapsedMs ?? DASH}ms`;
}

function renderRouterDetails(router: SessionRouterSummary): string[] {
    const lines: string[] = [];
    if (router.matchedBy === "acp-pin") {
        const provider = router.providerSequence.join(" → ") || DASH;
        const model = router.modelSequence.join(" → ") || DASH;
        const role = router.pinRole ? ` role=${router.pinRole}` : "";
        const session = router.pinSessionId ? ` session=${router.pinSessionId}` : "";
        lines.push(`${INDENT}acp-pin (${router.pinTransport ?? "acp"})${role} provider=${provider} model=${model}${session}`);
        return lines;
    }
    const providers = Object.entries(router.byProvider).map(
        ([provider, entry]) =>
            `${provider}: ${entry.requests} req, ${entry.failures} failed, ${Math.round(entry.elapsedMs / 1000)}s, tools=${entry.toolCalls}`
    );
    lines.push(`${INDENT}router (${router.matchedBy}) ${router.requests} requests; ${providers.join("; ") || "no results"}`);
    if (router.providerSequence.length > 1) lines.push(`${INDENT}PROVIDER HOPS ${router.providerSequence.join(" → ")}`);
    if (router.modelSequence.length > 0) lines.push(`${INDENT}upstream models ${router.modelSequence.join(" → ")}`);
    if (router.skipped && router.skipped.length > 0) lines.push(renderSkippedRouterSummary(router.skipped));
    const retryLine = renderRouterRetries(router);
    if (retryLine) lines.push(retryLine);
    for (const failure of router.failures) lines.push(renderRouterFailureLine(failure));
    const events = router.events ?? [];
    for (const event of events) lines.push(renderRouterEventLine(event));
    return lines;
}

function renderThreadEfficiency(efficiency: SessionThreadEfficiency): string[] {
    const { tokens, compaction, prompt } = efficiency;
    const tokenLine = tokens.observed
        ? `${INDENT}efficiency tokens=${formatCompactNumber(tokens.totalTokens)} ` +
          `(in=${formatCompactNumber(tokens.inputTokens)} cached=${formatCompactNumber(tokens.cachedInputTokens)} ` +
          `[${tokens.cacheHitPct ?? QUESTION}${PERCENT}] out=${formatCompactNumber(tokens.outputTokens)} ` +
          `reasoning=${formatCompactNumber(tokens.reasoningOutputTokens)} [${tokens.reasoningPct ?? QUESTION}${PERCENT}]) ` +
          `peak-in=${formatCompactNumber(tokens.peakInputTokens)} cache-drops=${tokens.cacheDrops}`
        : tokens.samples > 0
          ? `${INDENT}efficiency tokens=unavailable (${tokens.samples} samples; baseline or history incomplete)`
          : `${INDENT}efficiency tokens=unreported (0 non-zero samples)`;
    const compLine =
        `${INDENT}compactions=${compaction.count} (context_compacted=${compaction.contextCompactedEvents}) ` +
        `max-replacement=${compaction.maxReplacementItems} items/${formatBytes(compaction.maxReplacementBytes)}/imgs=${compaction.maxReplacementImages} ` +
        `response-images=${compaction.responseImageItems}`;
    const roots = Object.entries(prompt.skillsByRoot)
        .sort((a, b) => b[1] - a[1])
        .map(([root, count]) => `${root}=${count}`)
        .join(" ");
    const promptLine =
        `${INDENT}prompt dev=${formatBytes(prompt.initialDeveloperBytes)}/${prompt.initialDeveloperChars} chars/` +
        `${prompt.initialDeveloperTokens ?? QUESTION} tokens skills-block=${formatBytes(prompt.skillsCatalogBytes)} ` +
        `loaded=${prompt.skillsLoaded} (${roots || "none"}) read=${prompt.skillsRead.length}${skillReadPreview(prompt)}`;
    return [tokenLine, compLine, promptLine];
}

/**
The first skills a thread read, each with its read count when repeated.
*/
function skillReadPreview(prompt: SessionThreadPromptOverhead): string {
    if (prompt.skillsRead.length === 0) return "";
    const shown = prompt.skillsRead.slice(0, SKILL_READ_PREVIEW_LIMIT).map((skill) => {
        const count = prompt.skillReadCounts[skill] ?? 1;
        return count > 1 ? `${skill}×${count}` : skill;
    });
    const more = prompt.skillsRead.length > SKILL_READ_PREVIEW_LIMIT ? ", …" : "";
    return ` [${shown.join(", ")}${more}]`;
}

function renderThreadFailures(toolFailures: readonly SessionToolFailure[], shouldIncludeInput: boolean, shouldShowAllFailures: boolean): string[] {
    if (toolFailures.length === 0) return [];
    const lines: string[] = [];
    const counts = countBy(toolFailures.map((failure) => [failure.category ?? classifyToolFailure(failure.detail, failure.input), 1]));
    if (toolFailures.length > 1) {
        lines.push(`${INDENT}TOOL FAILURES total=${toolFailures.length} (${topCounts(counts)})`);
    }
    const shown = new Map<ToolFailureCategory, number>();
    const omitted = new Map<ToolFailureCategory, number>();
    for (const failure of toolFailures) {
        const category = failure.category ?? classifyToolFailure(failure.detail, failure.input);
        const seen = shown.get(category) ?? 0;
        if (shouldShowAllFailures || seen < FAILURE_CAP_PER_CATEGORY) {
            shown.set(category, seen + 1);
            lines.push(`${INDENT}TOOL FAILED ${failure.at.slice(11, 19)} ${failure.tool} call=${failure.callId} :: ${failure.detail}`);
            if (shouldIncludeInput && failure.input) {
                const renderedInput = shouldShowAllFailures ? failure.input : excerpt(failure.input, FAILURE_PREVIEW_INPUT_EXCERPT);
                lines.push(`${INDENT}  input=${renderedInput}`);
            }
        } else {
            omitted.set(category, (omitted.get(category) ?? 0) + 1);
        }
    }
    for (const [category, hidden] of omitted) {
        lines.push(`${INDENT}... (+${hidden} more ${category} failures; pass --all-failures to list all)`);
    }
    return lines;
}

function renderInvestigation(thread: SessionThreadTrace): string {
    const { investigation } = thread;
    if (!investigation.observed) return `${INDENT}investigation unavailable (no item events)`;
    const { context } = investigation;
    return [
        `${INDENT}investigation`,
        `first-edit=${investigation.firstEditAt === null ? "none" : investigation.firstEditAt.slice(11, 19) || QUESTION}`,
        `calls=${investigation.toolCalls}`,
        `tokens=${investigation.tokens ?? QUESTION}`,
        `files-read=${investigation.filesRead}`,
        `repeated-reads=${investigation.repeatedReads}`,
        `searches=${investigation.searches}`,
        `repeated-searches=${investigation.repeatedSearches}`,
        `ccc=${context.ccc}`,
        `graph=${context.graph}`,
        `lsp=${context.lsp}`
    ].join(" ");
}

function renderThreadSection(
    thread: SessionThreadTrace,
    router: SessionRouterSummary | undefined,
    options: {
        failures?: boolean;
        allFailures?: boolean;
        efficiency?: boolean;
    } = {}
): string[] {
    const lines: string[] = [
        `${THREAD_HEADING}${thread.id} ${thread.nickname ? `(${thread.nickname}) ` : ""}role=${thread.role ?? DASH} model=${thread.model ?? DASH} codex=${thread.cliVersion ?? DASH} client=${thread.clientSurface ?? DASH}`,
        `${INDENT}session=${thread.sessionId ?? DASH} parent=${thread.parentId ?? DASH} ${thread.start ?? QUESTION} → ${thread.end ?? QUESTION}`,
        `${INDENT}file=${thread.file}`
    ];
    for (const turn of thread.turns)
        lines.push(
            `${INDENT}turn ${turn.turnId} ${turn.started ?? QUESTION} → ${turn.ended ?? "open"} ${turn.outcome}${turn.detail ? ` :: ${turn.detail}` : ""}`
        );
    for (const gap of thread.gaps) lines.push(`${INDENT}GAP ${gap.seconds}s after ${gap.after} (${gap.at}) before ${gap.before}`);
    const tools = Object.entries(thread.tools).sort((a, b) => b[1] - a[1]);
    if (tools.length > 0) lines.push(`${INDENT}tools ${tools.map(([tool, count]) => `${tool}=${count}`).join(" ")}`);
    lines.push(renderInvestigation(thread));
    if (options.efficiency && thread.efficiency) {
        lines.push(...renderThreadEfficiency(thread.efficiency));
    }
    if (thread.turnEvidence) {
        lines.push(...renderNativeTranscriptTurnsLines(thread.turnEvidence, thread.turnEvidence.coverage === "observed" ? "observed" : "partial"));
    }
    if (thread.anomalies && thread.anomalies.tagOnlyMessages > 0) {
        lines.push(`${INDENT}ANOMALY tag-only assistant messages: ${thread.anomalies.tagOnlyMessages} (${thread.anomalies.samples.join(", ")})`);
    }
    lines.push(...renderThreadFailures(thread.toolFailures, options.failures ?? false, options.allFailures ?? false));
    if (router) lines.push(...renderRouterDetails(router));
    return lines;
}

function renderLiveSection(live: SessionLiveReport): string[] {
    const { router, openThreads, processes, services, drift } = live;
    const lines: string[] = [
        LIVE_HEADING,
        router.reachable
            ? `${INDENT}router (started ${router.startedAt}) live agents=${router.canonicalLiveCount} byState=${JSON.stringify(router.byState)} byRole=${JSON.stringify(router.liveByRole)}`
            : `${INDENT}router /status unreachable`,
        `${INDENT}threads with an open turn (written in the last 10 min): ${openThreads.length}${openThreads.length > 0 ? ` (${openThreads.map((thread) => thread.id).join(", ")})` : ""}`
    ];
    if (router.canonicalLiveCount !== null && router.canonicalLiveCount !== openThreads.length) {
        lines.push(
            `${INDENT}LIVE COUNT MISMATCH: router ${router.canonicalLiveCount} vs ${openThreads.length} open threads -- above: something keys activity per request; below: reports land on the wrong agent, or an agent went stale`
        );
    }
    for (const service of services) lines.push(`${INDENT}service pid=${service.pid} started=${service.started} ${service.script}`);
    if (drift) {
        lines.push(
            `${INDENT}deployed $CODEX_HOME/src vs checkout: ${drift.checked} files, ${drift.differing.length} differ, ${drift.missing.length} not in checkout`
        );
        for (const file of drift.differing.slice(0, 15)) lines.push(`${INDENT}DRIFT ${file}`);
    }
    lines.push(`${INDENT}provider CLIs / MCP servers running: ${processes.length === 0 ? "none" : ""}`);
    for (const line of processes) lines.push(`${INDENT}  ${line}`);
    return lines;
}

function renderEfficiencySection(efficiency: SessionEfficiencySummary): string[] {
    const lines: string[] = [
        EFFICIENCY_HEADING,
        `${INDENT}disabledProviders=${JSON.stringify(efficiency.disabledProviders)} nullRoleModels=${JSON.stringify(efficiency.nullRoleModels)}`
    ];
    const providerLastFailures = efficiency.providerLastFailures ?? [];
    for (const provider of providerLastFailures) {
        lines.push(
            `${INDENT}provider ${provider.provider}: status=${provider.status ?? DASH} cooldown=${provider.cooldownKind ?? "none"} lastFailure=${provider.lastFailureClass ?? DASH} (${provider.lastFailureStatus ?? DASH})`
        );
    }
    return lines;
}

function renderItemLine(item: SessionThreadItem): string {
    return `${INDENT}${item.at.slice(11, 19)} ${item.kind} ${item.detail}`;
}

function renderAcpPinsSection(pins: NonNullable<SessionDiagnosticsReport["acpPins"]>): string[] {
    const lines = [`== acp session pins (${pins.length})`];
    for (const pin of pins) {
        const state = pin.closedAt ? `closed=${pin.closedAt}` : "active";
        lines.push(
            `${INDENT}${pin.sessionId} (${pin.transport}) role=${pin.role} provider=${pin.provider} model=${pin.model} ${state}${pin.acpSessionId ? ` acp=${pin.acpSessionId}` : ""}${pin.opencliConversationId ? ` conversation=${pin.opencliConversationId}` : ""}`
        );
    }
    return lines;
}

function formatNativeTurnCategories(segment: NativeTurnSegment): string {
    return Object.entries(segment.operations.byCategory)
        .filter(([, count]) => count > 0)
        .map(([category, count]) => `${category}=${count}`)
        .join(" ");
}

function formatNativeTokenField(field: NativeTurnSegment["usage"]["input"], requestCount: number, snapshotCoverage: "observed" | "partial"): string {
    const isPartial = snapshotCoverage === "partial" || field.observedRequests !== requestCount;
    const value = field.tokens === null ? DASH : `${isPartial ? "≥ " : ""}${field.tokens}`;
    return `${value} (${field.observedRequests}/${requestCount} requests)`;
}

function renderNativeTurnSegmentLines(segment: NativeTurnSegment, snapshotCoverage: "observed" | "partial"): string[] {
    const categories = formatNativeTurnCategories(segment);
    const opModifiers = [
        segment.operations.conflictingOperations > 0 ? `conflicts=${segment.operations.conflictingOperations}` : null,
        segment.operations.unidentifiedOperations > 0 ? `unidentified=${segment.operations.unidentifiedOperations}` : null
    ]
        .filter((part): part is string => part !== null)
        .join(" ");
    const opDetails = [segment.operations.coverage, opModifiers, categories].filter((part) => part.length > 0).join(" ");
    const { usage } = segment;
    const summaryLine =
        `${INDENT}${INDENT}turn #${segment.index + 1} origin=${segment.origin} boundary=${segment.boundary}` +
        ` started=${segment.startedAt ?? DASH} window=${segment.firstRequestAt ?? DASH}→${segment.lastRequestAt ?? DASH}` +
        ` provider=${segment.provider ?? DASH} models=${segment.models.join(",") || DASH}` +
        ` requests=${segment.requests} (ok=${segment.successfulRequests} err=${segment.apiErrorRequests} unk=${segment.unknownOutcomeRequests})` +
        ` tokens=${usage.totalTokens ?? DASH} (${usage.coverage})` +
        ` ops=${segment.operations.totalOperations} (${opDetails})`;
    const tokenLine =
        `${INDENT}${INDENT}${INDENT}tokens input=${formatNativeTokenField(usage.input, segment.requests, snapshotCoverage)}` +
        ` cache-read=${formatNativeTokenField(usage.cacheReadInput, segment.requests, snapshotCoverage)}` +
        ` cache-creation=${formatNativeTokenField(usage.cacheCreationInput, segment.requests, snapshotCoverage)}` +
        ` output=${formatNativeTokenField(usage.output, segment.requests, snapshotCoverage)}`;
    return [summaryLine, tokenLine];
}

function renderNativeTranscriptTurnsLines(turns: NativeTranscriptTurnsEvidence, snapshotCoverage: "observed" | "partial"): string[] {
    const header =
        `${INDENT}per-turn segments coverage=${turns.coverage} starts=${turns.totalStarts} shown=${turns.segments.length}` +
        `${turns.truncated ? " truncated=true" : ""}` +
        `${turns.unattributedRequests > 0 ? ` unattributed-requests=${turns.unattributedRequests}` : ""}`;
    return [header, ...turns.segments.flatMap((segment) => renderNativeTurnSegmentLines(segment, snapshotCoverage))];
}

function renderNativeInvocationEvidenceLines(evidence: NativeInvocationEvidence): string[] {
    const categories =
        Object.entries(evidence.operations.byCategory)
            .filter(([, count]) => count > 0)
            .map(([category, count]) => `${category}=${count}`)
            .join(",") || DASH;
    const lines = [
        `${INDENT}Antigravity model invocations coverage=${evidence.coverage} starts=${evidence.totalStarts} shown=${evidence.segments.length}` +
            `${evidence.unmatchedEnds > 0 ? ` unmatched-ends=${evidence.unmatchedEnds}` : ""}` +
            `${evidence.truncated ? " truncated=true" : ""}`,
        `${INDENT}session tool operations coverage=${evidence.operations.coverage} starts=${evidence.operations.totalOperations} unidentified=${evidence.operations.unidentifiedOperations} categories=${categories}`,
        `${INDENT}Antigravity hooks do not report token usage; these are model invocations, not human turns.`
    ];
    for (const segment of evidence.segments) {
        lines.push(
            `${INDENT}invocation #${segment.index + 1} boundary=${segment.boundary} started=${segment.startedAt ?? DASH} ended=${segment.endedAt ?? DASH} model=${segment.model ?? DASH}`
        );
    }
    return lines;
}
function renderNativeTranscriptLines(transcript: NonNullable<NonNullable<SessionDiagnosticsReport["nativeSession"]>["transcript"]>): string[] {
    const { requests, userEvents, host, turns } = transcript;
    if (requests === null || userEvents === null || host === null) return ["Claude Desktop transcript evidence not observed."];
    const usage = requests.usage;
    const snapshotCoverage = requests.coverage === "observed" && userEvents.coverage === "observed" ? "observed" : "partial";
    const lines = [
        `Claude Desktop transcript evidence: ${transcript.status} (recorded snapshot, not managed Router usage).`,
        `${INDENT}provider requests=${requests.requests} coverage=${requests.coverage} successful responses=${requests.successfulRequests} API errors=${requests.apiErrorRequests} unknown outcomes=${requests.unknownOutcomeRequests}`,
        `${INDENT}native tokens coverage=${usage.coverage} total=${usage.totalTokens ?? DASH} input=${formatNativeTokenField(usage.input, requests.requests, requests.coverage)} cache-read=${formatNativeTokenField(usage.cacheReadInput, requests.requests, requests.coverage)} cache-creation=${formatNativeTokenField(usage.cacheCreationInput, requests.requests, requests.coverage)} output=${formatNativeTokenField(usage.output, requests.requests, requests.coverage)}`,
        `${INDENT}user events coverage=${userEvents.coverage} human starts=${userEvents.humanStarts} host synthetic=${userEvents.hostSyntheticStarts} task notifications=${userEvents.taskNotificationStarts} peer starts=${userEvents.peerStarts} unknown starts=${userEvents.unknownStarts} tool-result continuations=${userEvents.toolResultContinuations}`,
        `${INDENT}transcript runtime versions=${host.transcriptVersions.join(",") || DASH} Desktop app version=not observed`
    ];
    if (turns) lines.push(...renderNativeTranscriptTurnsLines(turns, snapshotCoverage));
    return lines;
}

/**
Render one session's diagnostics as text.

The rendering is deterministic: the same report always produces the same
text, so the CLI's output and the Control API's `?format=text` response are
byte-identical for the same evidence.
*/
function renderNativeSessionLines(report: SessionDiagnosticsReport): string[] {
    const native = report.nativeSession;
    if (!native) return [];
    const workspaces = native.workspaceHistory && native.workspaceHistory.length > 0 ? native.workspaceHistory.join(",") : (native.workspace ?? DASH);
    const lines = [
        `Native session ${report.rootSessionId ?? report.requestedId} client=${report.clientSurface ?? DASH} model=${native.model ?? DASH} workspace=${workspaces}`,
        `first-observed=${native.firstObservedAt ?? DASH} started=${native.startedAt ?? DASH} last-observed=${native.lastObservedAt} ended=${native.endedAt ?? DASH}`,
        ...(native.transcript === undefined
            ? [
                  native.observedTurns && native.observedTurns.length > 0
                      ? `Browser-observed native turns: ${native.observedTurns.length} (native transcript and host model usage not observed).`
                      : native.invocationEvidence
                        ? "Native transcript, token usage and human turn completion not observed; Antigravity invocation and operation hooks are reported separately."
                        : "Native transcript and per-turn diagnostics not observed."
              ]
            : renderNativeTranscriptLines(native.transcript))
    ];
    if (native.invocationEvidence) lines.push(...renderNativeInvocationEvidenceLines(native.invocationEvidence));
    const observedTurns = native.observedTurns ?? [];
    for (const turn of observedTurns) {
        const duration = turn.durationMs === null ? DASH : `${Math.round(turn.durationMs)}ms`;
        const interTurn = turn.interTurnMs === null ? DASH : `${Math.round(turn.interTurnMs)}ms`;
        lines.push(`${INDENT}turn=${turn.turnKey} outcome=${turn.outcome} duration=${duration} inter-turn=${interTurn} goal=${turn.goalId ?? DASH}`);
    }
    return lines;
}

function renderStandaloneRouterSection(report: SessionDiagnosticsReport): string[] {
    const threadIds = new Set(report.threads.map((thread) => thread.id));
    const standaloneRouter = report.router.filter((entry) => !threadIds.has(entry.thread));
    if (standaloneRouter.length === 0) return [];
    const lines = ["Router summaries (delegated sessions):"];
    for (const summary of standaloneRouter) {
        const providers = Object.entries(summary.byProvider)
            .map(([provider, stats]) => `${provider}:${stats.requests}(fail=${stats.failures})`)
            .join(",");
        const providerList = providers || summary.providerSequence.join(",") || DASH;
        lines.push(
            `${INDENT}${summary.thread} role=${summary.pinRole ?? DASH} req=${summary.requests} fail=${summary.failures.length} providers=${providerList}`
        );
    }
    return lines;
}

/**
One line saying whether the orchestrator delegated, or that no rollout covers it.
*/
function renderDelegationCounts(delegation: SessionDelegationSummary): string {
    if (delegation.coverage === "not_covered") return "delegation: orchestrator MCP calls not covered by any rollout";
    return (
        `delegation: calls=${delegation.delegationCalls} task_watch=${delegation.taskWatchCalls} ` +
        `orchestrator-mcp=${delegation.orchestratorMcpCalls} inline-mcp=${delegation.inlineMcpCalls} tasks=${delegation.tasks.length}`
    );
}

function renderDelegationSection(delegation: SessionDelegationSummary): string[] {
    const lines = [renderDelegationCounts(delegation)];
    for (const task of delegation.tasks) {
        lines.push(`${INDENT}${task.id} ${task.kind} role=${task.role ?? DASH} status=${task.status ?? DASH} source=${task.statusSource}`);
    }
    return lines;
}

function renderLinkedGoalLiveness(liveness: NonNullable<SessionDiagnosticsReport["linkedGoals"]>[number]["liveness"]): string {
    if (!liveness) return `${INDENT}${INDENT}continuation liveness not observed`;
    return `${INDENT}${INDENT}continuation wait=${liveness.waitReason ?? DASH} next=${liveness.nextRecoveryAction ?? DASH} pending-since=${liveness.pendingSince ?? DASH} observed-at=${liveness.lastObservedAt ?? DASH} settled-at=${liveness.lastSettlementAt ?? DASH} overdue=${liveness.overdue}`;
}

function renderDelegatedLineageSections(report: SessionDiagnosticsReport): string[] {
    const lines: string[] = [...renderDelegationSection(report.delegation)];
    if (report.acpPins && report.acpPins.length > 0) {
        lines.push(...renderAcpPinsSection(report.acpPins));
    }
    if (report.delegatedTasks && report.delegatedTasks.length > 0) {
        lines.push("Delegated tasks:");
        for (const task of report.delegatedTasks) {
            lines.push(
                `${INDENT}${task.taskId} role=${task.role} status=${task.status} worker=${task.workerSession ?? DASH} goal=${task.goalId ?? DASH} updated=${task.updatedAt}`
            );
        }
    }
    if (report.peerRequests && report.peerRequests.length > 0) {
        lines.push("Peer requests:");
        for (const peer of report.peerRequests) {
            lines.push(
                `${INDENT}${peer.requestId} ${peer.originatorAlias}->${peer.targetAlias} status=${peer.status} goal=${peer.goalId ?? DASH} updated=${peer.updatedAt}`
            );
        }
    }
    if (report.linkedGoals && report.linkedGoals.length > 0) {
        lines.push("Linked goals:");
        for (const goal of report.linkedGoals) {
            const progress = goal.progressPercent === null ? DASH : `${goal.progressPercent}%`;
            const continuations = goal.budget.continuationsDispatched === null ? DASH : goal.budget.continuationsDispatched;
            lines.push(
                `${INDENT}${goal.goalId} status=${goal.status} progress=${progress} continuations=${continuations} workspace=${goal.workspace ?? DASH}`,
                renderLinkedGoalLiveness(goal.liveness)
            );
        }
    }
    return lines;
}

function hasNativeChildEvidence(report: SessionDiagnosticsReport): boolean {
    return (
        report.threads.length > 0 ||
        (report.acpPins?.length ?? 0) > 0 ||
        (report.delegatedTasks?.length ?? 0) > 0 ||
        (report.peerRequests?.length ?? 0) > 0 ||
        (report.linkedGoals?.length ?? 0) > 0 ||
        report.router.length > 0
    );
}

/**
The version the originating client reported about itself, with the evidence
it came from.

A delegated task is read against the client that delegated it, so the
client's own evidence speaks for it. A browser chat is not a client program
with a build of its own. A client that reports a build of its own was asked
for one and had none; a host that never reports one is reported as such.
*/
function renderClientVersionLine(report: SessionDiagnosticsReport): string {
    const label = clientVersionLabel(report.clientSurface);
    if (report.clientVersion && isClientOwnBuild(report.clientSurface, report.clientVersion.source)) {
        return `${label} ${report.clientVersion.version} (${clientVersionSourceLabel(report.clientVersion.source)}) client=${report.clientSurface ?? DASH}`;
    }
    if (report.clientSurface === "chatgpt") return `${label} Not applicable client=${report.clientSurface ?? DASH}`;
    // A host that never reports a build of itself is reported as such; a
    // client that could report one but whose record carries none, and a
    // session with no observed client at all, is not observed.
    const absent = report.clientSurface === null || hasClientVersionChannel(report.clientSurface) ? "Unknown" : "Not reported";
    return `${label} ${absent} client=${report.clientSurface ?? DASH}`;
}

export function renderSessionDiagnosticsReport(report: SessionDiagnosticsReport, options: SessionDiagnosticsTextOptions = {}): string {
    const showEfficiency = options.efficiency ?? report.efficiency !== null;
    const out: string[] = [];
    if (!report.found) {
        out.push("No rollout or retained native lifecycle observation found for that id. Try --recent.");
    }
    out.push(renderClientVersionLine(report));
    if (report.nativeSession) {
        out.push(...renderNativeSessionLines(report));
        if (!hasNativeChildEvidence(report)) {
            return out.join("\n");
        }
    }
    const routerByThread = new Map(report.router.map((entry) => [entry.thread, entry]));
    for (const thread of report.threads) {
        const router = routerByThread.get(thread.id);
        out.push(
            ...renderThreadSection(thread, router, {
                ...options,
                efficiency: showEfficiency
            })
        );
    }
    out.push(...renderStandaloneRouterSection(report), ...renderDelegatedLineageSections(report));
    if (options.events) {
        for (const event of report.eventsPage.items) out.push(renderRouterEventLine(event));
    }
    if (options.items) {
        for (const item of report.itemsPage.items) out.push(renderItemLine(item));
    }
    if (report.live) out.push(...renderLiveSection(report.live));
    if (report.efficiency) out.push(...renderEfficiencySection(report.efficiency));
    out.push(LOG_HEADING);
    for (const log of report.logs.slice(0, 8)) out.push(`${INDENT}${log.modified} ${String(log.bytes).padStart(10)} ${log.file}`);
    return out.join("\n");
}

/**
Render the recent-sessions listing as text.
*/
export function renderRecentSessions(response: SessionRecentListResponse): string {
    return response.sessions
        .map(
            (session) =>
                `${session.lastWrite} ${session.id} threads=${session.id.startsWith("native:") ? DASH : session.threads} client=${session.clientSurface ?? DASH} started=${session.started} cwd=${session.cwd ?? DASH}`
        )
        .join("\n");
}

function formatNativeUsageTokenSummary(nativeUsage: SessionNativeUsageAggregate): string {
    if (nativeUsage.coverage === "observed" && nativeUsage.usage.totalTokens !== null) {
        return `${formatCompactNumber(nativeUsage.usage.totalTokens)}(native)`;
    }
    if (nativeUsage.coverage === "partial") return "partial(native)";
    return DASH;
}

/**
Render one fleet-scan row as text.
*/
export function renderFleetSessionRow(row: FleetSessionRow): string {
    const repository = lastSegment(row.cwd);
    const topFail = row.topFailureCategory ? ` (${row.topFailureCategory})` : "";
    const providerSummary =
        row.providers === null
            ? DASH
            : Object.entries(row.providers)
                  .sort((a, b) => b[1] - a[1])
                  .map(([provider, count]) => `${provider}:${count}`)
                  .join(",");
    const skipCount = row.routerSkipped === null ? DASH : Object.values(row.routerSkipped).reduce((total, count) => total + count, 0);
    const nativeTokens =
        row.nativeUsage && row.nativeUsage.coverage !== "unavailable" ? ` native-tok=${formatNativeUsageTokenSummary(row.nativeUsage)}` : "";
    return (
        `${INDENT}${row.lastWrite.slice(0, 16)} ${row.id} [${repository}] client=${row.clientSurface ?? DASH} rollout=${row.rolloutCoverage} th=${row.threads ?? DASH} tok=${row.totalTokens === null ? DASH : formatCompactNumber(row.totalTokens)}${nativeTokens} ` +
        `cache=${row.cacheHitPct ?? QUESTION}${PERCENT} drops=${row.cacheDrops ?? DASH} comp=${row.compactions ?? DASH} skills<=${row.maxSkillsLoaded ?? DASH} ` +
        `fail=${row.toolFailures ?? DASH}${topFail} hooks=${row.preToolUseBlocks ?? DASH} skip=${skipCount} req=${row.routerRequests ?? DASH} providers=${providerSummary || DASH} ` +
        `delegations=${row.delegation.delegationCalls ?? DASH} inline-mcp=${row.delegation.inlineMcpCalls ?? DASH} recorded-tasks=${row.delegation.tasks.length}`
    );
}

/**
Render the fleet scan as text.
*/
export function renderFleetScanReport(report: SessionFleetScanResponse): string {
    const totals = report.totals;
    const lines = [
        `== fleet scan (${totals.sessions} sessions, ${totals.threads ?? DASH} threads)`,
        `${INDENT}coverage: rollouts=${totals.rolloutSessionsObserved}/${totals.sessions} tokens=${totals.tokenSessionsObserved}/${totals.sessions} router=${totals.routerSessionsObserved}/${totals.sessions}`,
        `${INDENT}totals: tokens=${totals.totalTokens === null ? DASH : formatCompactNumber(totals.totalTokens)} cache=${totals.cacheHitPct ?? QUESTION}${PERCENT} cache-drops=${totals.cacheDrops ?? DASH} compactions=${totals.compactions ?? DASH}`
    ];
    if (totals.nativeUsage && totals.nativeUsage.coverage !== "unavailable") {
        const nu = totals.nativeUsage;
        lines.push(
            `${INDENT}native-usage: coverage=${nu.coverage} sessions=${nu.sessionsObserved} observed/${nu.sessionsPartial} partial total=${nu.usage.totalTokens === null ? DASH : formatCompactNumber(nu.usage.totalTokens)} requests=${nu.requests}`
        );
    }
    for (const session of report.sessions) lines.push(renderFleetSessionRow(session));
    const categorySummary = Object.entries(totals.toolFailuresByCategory ?? {})
        .sort((a, b) => b[1] - a[1])
        .map(([category, count]) => `${category}=${count}`)
        .join(" ");
    if (categorySummary) lines.push(`${INDENT}failures-by-category: ${categorySummary}`);
    const delegation = totals.delegation;
    lines.push(
        `${INDENT}delegation: sessions=${delegation.sessionsDelegating ?? DASH}/${delegation.sessionsObserved} calls=${delegation.delegationCalls ?? DASH} ` +
            `task_watch=${delegation.taskWatchCalls ?? DASH} orchestrator-mcp=${delegation.orchestratorMcpCalls ?? DASH} inline-mcp=${delegation.inlineMcpCalls ?? DASH} recorded-tasks=${delegation.delegatedTasks}`
    );
    if (totals.routerSkippedByReason?.length) {
        lines.push(`${INDENT}router-skipped: ${totals.routerSkippedByReason.map((entry) => `${entry.key}=${entry.count}`).join(" ")}`);
    }
    if (totals.preToolUseReasons?.length) {
        lines.push(`${INDENT}top pretooluse blocks in rollouts:`);
        for (const item of totals.preToolUseReasons) lines.push(`${INDENT}  ${String(item.count).padStart(4)}  ${item.reason}`);
    }
    return lines.join("\n");
}

/**
Render the hook-denial summary as text.
*/
export function renderHookDenialsReport(summary: HookDenialSummary): string {
    let coverageText: string;
    if (summary.coverage.status === "partial") {
        coverageText = `coverage=partial (${summary.coverage.reasons.join(",")}; scanned ${summary.coverage.scannedBytes}/${summary.coverage.fileBytes} bytes)`;
    } else if (summary.coverage.status === "missing") {
        coverageText = "coverage=missing";
    } else {
        coverageText = "coverage=complete";
    }
    const lines = [
        `== hook denials (${summary.logFile}) since=${summary.cutoff} (${summary.sinceDays}d)`,
        `${INDENT}lines=${summary.totalLines} preToolUseDenials=${summary.preToolUseDenials} ${coverageText}`
    ];
    if (summary.preToolUseDenials === 0) {
        lines.push(
            `${INDENT}no structured PreToolUse denial entries in window (reinstall hooks to enable hooks.log capture, or use --scan-recent to aggregate historical rollout blocks)`
        );
        return lines.join("\n");
    }
    const policyText = Object.entries(summary.byPolicy)
        .sort((a, b) => b[1] - a[1])
        .map(([policy, count]) => `${policy}=${count}`)
        .join(" ");
    const roleText = Object.entries(summary.byRole)
        .sort((a, b) => b[1] - a[1])
        .map(([role, count]) => `${role}=${count}`)
        .join(" ");
    lines.push(`${INDENT}byPolicy: ${policyText}`, `${INDENT}byRole: ${roleText}`);
    if (summary.byReason.length > 0) {
        lines.push(`${INDENT}top reasons:`);
        for (const item of summary.byReason) lines.push(`${INDENT}  ${String(item.count).padStart(4)}  ${item.reason}`);
    }
    if (summary.topCommands.length > 0) {
        lines.push(`${INDENT}top blocked commands:`);
        for (const item of summary.topCommands) lines.push(`${INDENT}  ${String(item.count).padStart(4)}  [${item.policy}] ${item.commandHead}`);
    }
    return lines.join("\n");
}

/**
The added and removed line counts, or the fact that they were not measured.
*/
function formatLines(added: number | null, removed: number | null, status: string): string {
    return added === null || removed === null ? `unavailable (${status})` : `+${added}/-${removed} (${status})`;
}

/**
Render a scoped file-change and commit attribution report as text.
*/
export function renderChangeAttributionReport(report: SessionChangeAttributionReport): string {
    const { coverage, direct, inclusive, delegated, eventsPage } = report;
    const lines = [
        `== change attribution (coverage=${coverage.status}, observedAt=${coverage.observedAt}, truncated=${String(coverage.truncated)})`,
        `${INDENT}inclusive: commits=${inclusive.commits} (partial=${inclusive.partialCommits}) files=${inclusive.distinctFilesTouched} events=${inclusive.mutationEvents} added=${inclusive.filesAdded} modified=${inclusive.filesModified} deleted=${inclusive.filesDeleted} renamed=${inclusive.filesRenamed} committedFiles=${inclusive.committedFilesChanged} uncommittedFiles=${inclusive.uncommittedFilesTouched} lines=${formatLines(inclusive.linesAdded, inclusive.linesRemoved, inclusive.lineMeasurementStatus)}`,
        `${INDENT}direct: commits=${direct.commits} files=${direct.distinctFilesTouched} events=${direct.mutationEvents} lines=${formatLines(direct.linesAdded, direct.linesRemoved, direct.lineMeasurementStatus)}`,
        `${INDENT}delegated: commits=${delegated.commits} files=${delegated.distinctFilesTouched} events=${delegated.mutationEvents} lines=${formatLines(delegated.linesAdded, delegated.linesRemoved, delegated.lineMeasurementStatus)}`
    ];
    if (coverage.gaps.length > 0) {
        lines.push(`${INDENT}coverage-gaps: ${coverage.gaps.join(", ")}`);
    }
    if (eventsPage.items.length > 0) {
        lines.push(`${INDENT}events (${eventsPage.offset + 1}-${eventsPage.offset + eventsPage.items.length} of ${eventsPage.total}):`);
        for (const item of eventsPage.items) {
            const target = item.kind === "git_commit" ? `commit:${item.commitSha?.slice(0, 12) ?? DASH}` : (item.path ?? DASH);
            lines.push(
                `${INDENT}  ${item.timestamp} [${item.scopeRelation}] ${item.operation} ${target} tool=${item.tool} role=${item.role ?? DASH}`
            );
        }
    }
    return lines.join("\n");
}
