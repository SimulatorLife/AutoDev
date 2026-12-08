/**
Bounded reader and scoped aggregator for source-confirmed file-change and
commit-creation attribution evidence.

Reads `$CODEX_HOME/run/change-attribution.jsonl` (and rotated `.1.jsonl` when
present) with private-file validation, deduplicates retries/replays by eventId
and commit SHA, preserves direct vs delegated vs inclusive lineage without
double-counting distinct files, and reports explicit coverage and
partial/unavailable line-measurement semantics.
*/

import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";

import {
    type AggregateLineMeasurementStatus,
    CHANGE_ATTRIBUTION_CAPTURED_PATHS,
    CHANGE_ATTRIBUTION_KNOWN_GAPS,
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    CHANGE_ATTRIBUTION_PAGE_LIMIT,
    CHANGE_ATTRIBUTION_REPORT_SCHEMA,
    type ChangeAttributionActorBreakdown,
    type ChangeAttributionCoverage,
    type ChangeAttributionEvidenceItem,
    type ChangeAttributionLedgerRecord,
    changeAttributionLedgerRecordSchema,
    type ChangeAttributionScopeCounts,
    type ChangeAttributionScopeRelation,
    type ChangeAttributionWorkspaceBreakdown,
    type CommitAttributionRecord,
    compareStrings,
    emptyChangeAttributionScopeCounts,
    type FileMutationAttributionRecord,
    type SessionChangeAttributionReport
} from "@simulatorlife/autodev-core";

const LEDGER_FILENAME = "change-attribution.jsonl";
const LEDGER_ROTATED_FILENAME = "change-attribution.1.jsonl";
const MAX_LEDGER_READ_BYTES = 16 * 1024 * 1024;
const MAX_PARSED_RECORDS = 50_000;
const MAX_BREAKDOWN_ROWS = 64;

interface LedgerReadResult {
    readonly status: "observed" | "partial" | "unavailable";
    readonly records: readonly ChangeAttributionLedgerRecord[];
    readonly truncated: boolean;
    readonly extraGaps: readonly string[];
}

function readPrivateLedgerFile(
    file: string,
    maxBytes: number
): { readonly status: "ok" | "missing" | "unreadable"; readonly text: string; readonly truncated: boolean } {
    if (!existsSync(file)) return { status: "missing", text: "", truncated: false };
    let descriptor: number;
    try {
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return { status: "unreadable", text: "", truncated: false };
    }
    try {
        const stat = fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
            return { status: "unreadable", text: "", truncated: false };
        }
        const raw = readFileSync(descriptor, "utf8");
        if (Buffer.byteLength(raw, "utf8") > maxBytes) {
            const slice = raw.slice(-maxBytes);
            const firstNewline = slice.indexOf("\n");
            return {
                status: "ok",
                text: firstNewline === -1 ? "" : slice.slice(firstNewline + 1),
                truncated: true
            };
        }
        return { status: "ok", text: raw, truncated: false };
    } catch {
        return { status: "unreadable", text: "", truncated: false };
    } finally {
        closeSync(descriptor);
    }
}

export function readChangeAttributionLedger(codexHome: string): LedgerReadResult {
    const runDir = path.join(codexHome, "run");
    const rotated = readPrivateLedgerFile(path.join(runDir, LEDGER_ROTATED_FILENAME), Math.floor(MAX_LEDGER_READ_BYTES / 2));
    const current = readPrivateLedgerFile(path.join(runDir, LEDGER_FILENAME), MAX_LEDGER_READ_BYTES);

    if (current.status === "unreadable" || rotated.status === "unreadable") {
        return {
            status: "unavailable",
            records: [],
            truncated: false,
            extraGaps: ["change_attribution_ledger_unreadable"]
        };
    }

    if (current.status === "missing" && rotated.status === "missing") {
        return {
            status: "unavailable",
            records: [],
            truncated: false,
            extraGaps: ["change_attribution_ledger_missing"]
        };
    }

    const combinedText = [rotated.text, current.text].filter((part) => part.length > 0).join("\n");
    if (combinedText.length === 0) {
        return {
            status: "observed",
            records: [],
            truncated: false,
            extraGaps: []
        };
    }

    const seenEventIds = new Set<string>();
    const seenCommits = new Set<string>();
    const records: ChangeAttributionLedgerRecord[] = [];
    let truncated = rotated.truncated || current.truncated;
    let malformedLines = 0;

    for (const line of combinedText.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        if (records.length >= MAX_PARSED_RECORDS) {
            truncated = true;
            break;
        }
        let parsedJson: unknown;
        try {
            parsedJson = JSON.parse(trimmed) as unknown;
        } catch {
            malformedLines += 1;
            continue;
        }
        const validated = changeAttributionLedgerRecordSchema.safeParse(parsedJson);
        if (!validated.success) {
            malformedLines += 1;
            continue;
        }
        const record = validated.data;
        if (seenEventIds.has(record.eventId)) continue;
        if (record.kind === "git_commit") {
            const commitKey = `${record.repositoryRootDigest}:${record.commitSha}`;
            if (seenCommits.has(commitKey)) continue;
            seenCommits.add(commitKey);
        }
        seenEventIds.add(record.eventId);
        records.push(record);
    }

    const extraGaps: string[] = [];
    if (truncated) extraGaps.push("truncated_ledger_window");
    if (malformedLines > 0) extraGaps.push("malformed_ledger_entries_skipped");

    return {
        status: truncated || malformedLines > 0 ? "partial" : "observed",
        records,
        truncated,
        extraGaps
    };
}

export interface ChangeAttributionTaskWindow {
    readonly taskId: string;
    readonly workerSession: string;
    readonly startedAt: string | null;
    readonly endedAt: string | null;
    readonly descendantSessionIds?: readonly string[];
    readonly descendantTaskIds?: readonly string[];
}

export interface ChangeAttributionQuery {
    readonly codexHome: string;
    readonly sessionId?: string | null | undefined;
    readonly directSessionIds?: readonly string[] | undefined;
    readonly delegatedSessionIds?: readonly string[] | undefined;
    readonly delegatedTaskIds?: readonly string[] | undefined;
    readonly taskWindow?: ChangeAttributionTaskWindow | undefined;
    readonly goalId?: string | null | undefined;
    readonly workspace?: string | readonly string[] | null | undefined;
    readonly role?: string | readonly string[] | null | undefined;
    readonly provider?: string | readonly string[] | null | undefined;
    readonly model?: string | readonly string[] | null | undefined;
    readonly since?: string | null | undefined;
    readonly until?: string | null | undefined;
    readonly limit?: number | undefined;
    readonly offset?: number | undefined;
}

interface MatchedRecord {
    readonly record: ChangeAttributionLedgerRecord;
    readonly relation: ChangeAttributionScopeRelation;
}

function parseFiniteTimestamp(value: string | null | undefined): number | null {
    if (!value) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
}

function normalizeFilterValues(value: string | readonly string[] | null | undefined): ReadonlySet<string> | null {
    if (value === null || value === undefined) return null;
    const entries = typeof value === "string" ? [value] : value;
    const normalized = entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    return normalized.length > 0 ? new Set(normalized) : null;
}

function isTimestampWithin(timestamp: string, sinceMs: number | null, untilMs: number | null): boolean {
    const ms = Date.parse(timestamp);
    if (!Number.isFinite(ms)) return false;
    if (sinceMs !== null && ms < sinceMs) return false;
    if (untilMs !== null && ms > untilMs) return false;
    return true;
}

function matchesCommonFilters(
    record: ChangeAttributionLedgerRecord,
    filters: {
        readonly workspace: ReadonlySet<string> | null;
        readonly role: ReadonlySet<string> | null;
        readonly provider: ReadonlySet<string> | null;
        readonly model: ReadonlySet<string> | null;
        readonly goalId: string | null;
        readonly sinceMs: number | null;
        readonly untilMs: number | null;
    }
): boolean {
    if (!isTimestampWithin(record.timestamp, filters.sinceMs, filters.untilMs)) return false;
    if (filters.goalId && record.goalId !== filters.goalId) return false;
    if (filters.workspace && (!record.workspaceKey || !filters.workspace.has(record.workspaceKey))) return false;
    if (filters.role) {
        const effectiveRole = record.kind === "git_commit" ? (record.commitActorRole ?? record.role) : record.role;
        if (!effectiveRole || !filters.role.has(effectiveRole)) return false;
    }
    if (filters.provider) {
        const effectiveProvider = record.kind === "git_commit" ? (record.commitActorProvider ?? record.provider) : record.provider;
        if (!effectiveProvider || !filters.provider.has(effectiveProvider)) return false;
    }
    return !(filters.model && (!record.model || !filters.model.has(record.model)));
}

function resolveScopeRelation(record: ChangeAttributionLedgerRecord, query: ChangeAttributionQuery): ChangeAttributionScopeRelation | null {
    if (query.taskWindow) {
        const win = query.taskWindow;
        const startMs = parseFiniteTimestamp(win.startedAt);
        const endMs = parseFiniteTimestamp(win.endedAt);
        const descendantSessions = new Set(win.descendantSessionIds);
        const descendantTasks = new Set(win.descendantTaskIds);

        if (record.taskId) {
            if (record.taskId === win.taskId) return "direct";
            if (descendantTasks.has(record.taskId)) return "delegated";
            return null;
        }
        if (record.sessionId && record.sessionId === win.workerSession && isTimestampWithin(record.timestamp, startMs, endMs)) {
            return "direct";
        }
        if (record.sessionId && descendantSessions.has(record.sessionId)) return "delegated";
        return null;
    }

    if (query.goalId) {
        if (record.goalId !== query.goalId) return null;
        // If a sessionId is also provided, distinguish direct vs delegated; otherwise direct.
        if (query.sessionId && record.sessionId && record.sessionId !== query.sessionId) return "delegated";
        return "direct";
    }

    if (query.sessionId || (query.directSessionIds && query.directSessionIds.length > 0)) {
        const directSessions = new Set<string>(query.directSessionIds);
        if (query.sessionId) directSessions.add(query.sessionId);
        const delegatedSessions = new Set<string>(query.delegatedSessionIds);
        const delegatedTasks = new Set<string>(query.delegatedTaskIds);
        for (const direct of directSessions) delegatedSessions.delete(direct);

        if (record.sessionId && directSessions.has(record.sessionId)) return "direct";
        if ((record.sessionId && delegatedSessions.has(record.sessionId)) || (record.taskId && delegatedTasks.has(record.taskId))) {
            return "delegated";
        }
        return null;
    }

    // Fleet/workspace/agent query (no single session/task scope).
    return "direct";
}

/**
Disjoint-set / canonical path tracker within each repository root so that
renaming `a.ts -> b.ts` keeps both paths as one distinct file identity.
*/
class RepositoryFileIdentityTracker {
    readonly #parent = new Map<string, string>();

    private key(repositoryDigest: string, relPath: string): string {
        return `${repositoryDigest}:${relPath}`;
    }

    private find(node: string): string {
        let current = node;
        while (this.#parent.has(current) && this.#parent.get(current) !== current) {
            current = this.#parent.get(current) ?? current;
        }
        let cursor = node;
        while (cursor !== current) {
            const next = this.#parent.get(cursor) ?? current;
            this.#parent.set(cursor, current);
            cursor = next;
        }
        return current;
    }

    register(repositoryDigest: string, relPath: string, previousPath: string | null): string {
        const targetKey = this.key(repositoryDigest, relPath);
        if (!this.#parent.has(targetKey)) this.#parent.set(targetKey, targetKey);
        if (previousPath) {
            const previousKey = this.key(repositoryDigest, previousPath);
            if (!this.#parent.has(previousKey)) this.#parent.set(previousKey, previousKey);
            const rootPrevious = this.find(previousKey);
            const rootTarget = this.find(targetKey);
            if (rootPrevious !== rootTarget) {
                this.#parent.set(rootPrevious, rootTarget);
            }
        }
        return this.find(targetKey);
    }

    canonical(repositoryDigest: string, relPath: string): string {
        const targetKey = this.key(repositoryDigest, relPath);
        if (!this.#parent.has(targetKey)) this.#parent.set(targetKey, targetKey);
        return this.find(targetKey);
    }
}

interface LineAccumulator {
    added: number;
    removed: number;
    measuredCount: number;
    unmeasuredCount: number;
}

function recordLineMeasurement(accumulator: LineAccumulator, added: number | null, removed: number | null, isComplete: boolean): void {
    if (isComplete && added !== null && removed !== null) {
        accumulator.added += added;
        accumulator.removed += removed;
        accumulator.measuredCount += 1;
    } else {
        accumulator.unmeasuredCount += 1;
    }
}

function finalizeLines(accumulator: LineAccumulator): {
    readonly linesAdded: number | null;
    readonly linesRemoved: number | null;
    readonly lineMeasurementStatus: AggregateLineMeasurementStatus;
} {
    if (accumulator.measuredCount === 0 && accumulator.unmeasuredCount === 0) {
        return { linesAdded: null, linesRemoved: null, lineMeasurementStatus: "none" };
    }
    if (accumulator.unmeasuredCount > 0) {
        return {
            linesAdded: null,
            linesRemoved: null,
            lineMeasurementStatus: accumulator.measuredCount > 0 ? "partial" : "unavailable"
        };
    }
    return {
        linesAdded: accumulator.added,
        linesRemoved: accumulator.removed,
        lineMeasurementStatus: "complete"
    };
}

function aggregateRecords(records: readonly ChangeAttributionLedgerRecord[]): ChangeAttributionScopeCounts {
    if (records.length === 0) return emptyChangeAttributionScopeCounts();

    const tracker = new RepositoryFileIdentityTracker();
    // Pass 1: register all renames so canonical file IDs are consistent regardless of order.
    for (const record of records) {
        if (record.kind === "file_mutation") {
            if (record.operation !== "directory_created") {
                tracker.register(record.repositoryRootDigest, record.path, record.operation === "renamed" ? record.previousPath : null);
            }
        } else {
            for (const file of record.files) {
                tracker.register(record.repositoryRootDigest, file.path, file.status === "renamed" ? file.previousPath : null);
            }
        }
    }

    const commitsByKey = new Map<string, CommitAttributionRecord>();
    const mutations: FileMutationAttributionRecord[] = [];
    for (const record of records) {
        if (record.kind === "git_commit") {
            const key = `${record.repositoryRootDigest}:${record.commitSha}`;
            if (!commitsByKey.has(key)) commitsByKey.set(key, record);
        } else {
            mutations.push(record);
        }
    }

    const distinctTouched = new Set<string>();
    const filesAdded = new Set<string>();
    const filesModified = new Set<string>();
    const filesDeleted = new Set<string>();
    const filesRenamed = new Set<string>();
    const latestMutationAt = new Map<string, number>();
    const latestCommitAt = new Map<string, number>();
    const committedFiles = new Set<string>();

    const lines: LineAccumulator = { added: 0, removed: 0, measuredCount: 0, unmeasuredCount: 0 };

    const workspaceBuckets = new Map<
        string,
        {
            commits: Set<string>;
            files: Set<string>;
            mutationEvents: number;
            lines: LineAccumulator;
        }
    >();
    const actorBuckets = new Map<
        string,
        {
            role: string | null;
            provider: string | null;
            model: string | null;
            commits: Set<string>;
            files: Set<string>;
            mutationEvents: number;
            lines: LineAccumulator;
        }
    >();

    const getWorkspaceBucket = (workspaceKey: string | null) => {
        const key = workspaceKey ?? "unattributed";
        let bucket = workspaceBuckets.get(key);
        if (!bucket) {
            bucket = {
                commits: new Set(),
                files: new Set(),
                mutationEvents: 0,
                lines: { added: 0, removed: 0, measuredCount: 0, unmeasuredCount: 0 }
            };
            workspaceBuckets.set(key, bucket);
        }
        return bucket;
    };

    const getActorBucket = (role: string | null, provider: string | null, model: string | null) => {
        const key = JSON.stringify([role, provider, model]);
        let bucket = actorBuckets.get(key);
        if (!bucket) {
            bucket = {
                role,
                provider,
                model,
                commits: new Set(),
                files: new Set(),
                mutationEvents: 0,
                lines: { added: 0, removed: 0, measuredCount: 0, unmeasuredCount: 0 }
            };
            actorBuckets.set(key, bucket);
        }
        return bucket;
    };

    for (const mutation of mutations) {
        const wsBucket = getWorkspaceBucket(mutation.workspaceKey);
        const actorBucket = getActorBucket(mutation.role, mutation.provider, mutation.model);
        wsBucket.mutationEvents += 1;
        actorBucket.mutationEvents += 1;

        if (mutation.operation !== "directory_created") {
            const canonical = tracker.canonical(mutation.repositoryRootDigest, mutation.path);
            distinctTouched.add(canonical);
            wsBucket.files.add(canonical);
            actorBucket.files.add(canonical);

            const ts = Date.parse(mutation.timestamp);
            if (Number.isFinite(ts)) {
                const previous = latestMutationAt.get(canonical);
                if (previous === undefined || ts > previous) latestMutationAt.set(canonical, ts);
            }

            if (mutation.operation === "created" || mutation.operation === "copied") filesAdded.add(canonical);
            else if (mutation.operation === "modified") filesModified.add(canonical);
            else if (mutation.operation === "deleted") filesDeleted.add(canonical);
            else if (mutation.operation === "renamed") filesRenamed.add(canonical);

            const isMeasured = mutation.lineStatus === "measured";
            recordLineMeasurement(lines, mutation.linesAdded, mutation.linesRemoved, isMeasured);
            recordLineMeasurement(wsBucket.lines, mutation.linesAdded, mutation.linesRemoved, isMeasured);
            recordLineMeasurement(actorBucket.lines, mutation.linesAdded, mutation.linesRemoved, isMeasured);
        }
    }

    let partialCommits = 0;
    for (const commit of commitsByKey.values()) {
        if (commit.partial) partialCommits += 1;
        const commitKey = `${commit.repositoryRootDigest}:${commit.commitSha}`;
        const wsBucket = getWorkspaceBucket(commit.workspaceKey);
        const actorRole = commit.commitActorRole ?? commit.role;
        const actorProvider = commit.commitActorProvider ?? commit.provider;
        const actorBucket = getActorBucket(actorRole, actorProvider, commit.model);
        wsBucket.commits.add(commitKey);
        actorBucket.commits.add(commitKey);

        const ts = Date.parse(commit.timestamp);
        for (const file of commit.files) {
            const canonical = tracker.canonical(commit.repositoryRootDigest, file.path);
            committedFiles.add(canonical);
            distinctTouched.add(canonical);
            wsBucket.files.add(canonical);
            actorBucket.files.add(canonical);

            if (Number.isFinite(ts)) {
                const previous = latestCommitAt.get(canonical);
                if (previous === undefined || ts > previous) latestCommitAt.set(canonical, ts);
            }

            if (file.status === "added") filesAdded.add(canonical);
            else if (file.status === "modified") filesModified.add(canonical);
            else if (file.status === "deleted") filesDeleted.add(canonical);
            else if (file.status === "renamed") filesRenamed.add(canonical);
        }

        // Only fold commit line totals into the aggregate line accumulator when
        // no file mutations were recorded for this scope, OR when the commit itself
        // is partial (which makes total lines partial/unavailable). Avoids
        // double-counting lines from both a file edit AND its subsequent commit.
        if (mutations.length === 0 || commit.partial) {
            const isComplete = !commit.partial;
            recordLineMeasurement(lines, commit.linesAdded, commit.linesRemoved, isComplete);
            recordLineMeasurement(wsBucket.lines, commit.linesAdded, commit.linesRemoved, isComplete);
            recordLineMeasurement(actorBucket.lines, commit.linesAdded, commit.linesRemoved, isComplete);
        }
    }

    let uncommittedFilesTouched = 0;
    for (const [canonical, mutatedAt] of latestMutationAt) {
        const committedAt = latestCommitAt.get(canonical);
        if (committedAt === undefined || mutatedAt > committedAt) {
            uncommittedFilesTouched += 1;
        }
    }

    const totalLines = finalizeLines(lines);

    const byWorkspace: ChangeAttributionWorkspaceBreakdown[] = Array.from(workspaceBuckets, ([workspaceKey, bucket]) => {
            const bucketLines = finalizeLines(bucket.lines);
            return {
                workspaceKey,
                commits: bucket.commits.size,
                distinctFilesTouched: bucket.files.size,
                mutationEvents: bucket.mutationEvents,
                linesAdded: bucketLines.linesAdded,
                linesRemoved: bucketLines.linesRemoved,
                lineMeasurementStatus: bucketLines.lineMeasurementStatus
            };
        })
        .sort((a, b) => b.distinctFilesTouched - a.distinctFilesTouched || b.commits - a.commits || compareStrings(a.workspaceKey, b.workspaceKey))
        .slice(0, MAX_BREAKDOWN_ROWS);

    const byActor: ChangeAttributionActorBreakdown[] = Array.from(actorBuckets.values(), (bucket) => {
            const bucketLines = finalizeLines(bucket.lines);
            return {
                role: bucket.role,
                provider: bucket.provider,
                model: bucket.model,
                commits: bucket.commits.size,
                distinctFilesTouched: bucket.files.size,
                mutationEvents: bucket.mutationEvents,
                linesAdded: bucketLines.linesAdded,
                linesRemoved: bucketLines.linesRemoved,
                lineMeasurementStatus: bucketLines.lineMeasurementStatus
            };
        })
        .sort((a, b) => b.distinctFilesTouched - a.distinctFilesTouched || b.commits - a.commits || compareStrings(a.role ?? "", b.role ?? ""))
        .slice(0, MAX_BREAKDOWN_ROWS);

    return {
        commits: commitsByKey.size,
        partialCommits,
        distinctFilesTouched: distinctTouched.size,
        mutationEvents: mutations.length,
        filesAdded: filesAdded.size,
        filesModified: filesModified.size,
        filesDeleted: filesDeleted.size,
        filesRenamed: filesRenamed.size,
        linesAdded: totalLines.linesAdded,
        linesRemoved: totalLines.linesRemoved,
        lineMeasurementStatus: totalLines.lineMeasurementStatus,
        committedFilesChanged: committedFiles.size,
        uncommittedFilesTouched,
        byWorkspace,
        byActor
    };
}

function toEvidenceItem(entry: MatchedRecord): ChangeAttributionEvidenceItem {
    const { record, relation } = entry;
    if (record.kind === "git_commit") {
        return {
            eventId: record.eventId,
            kind: "git_commit",
            timestamp: record.timestamp,
            scopeRelation: relation,
            workspaceKey: record.workspaceKey,
            worktreeId: record.worktreeId,
            source: record.source,
            tool: record.tool,
            operation: record.isAmend ? "commit_amend" : "commit",
            path: null,
            previousPath: null,
            commitSha: record.commitSha,
            isAmend: record.isAmend,
            filesChanged: record.filesChanged,
            linesAdded: record.linesAdded,
            linesRemoved: record.linesRemoved,
            lineStatus: record.partial ? "unavailable" : "measured",
            partial: record.partial,
            role: record.role,
            provider: record.provider,
            model: record.model,
            commitActorRole: record.commitActorRole,
            commitActorProvider: record.commitActorProvider,
            attribution: record.attribution,
            sessionId: record.sessionId,
            taskId: record.taskId,
            parentSessionId: record.parentSessionId,
            goalId: record.goalId
        };
    }
    return {
        eventId: record.eventId,
        kind: "file_mutation",
        timestamp: record.timestamp,
        scopeRelation: relation,
        workspaceKey: record.workspaceKey,
        worktreeId: record.worktreeId,
        source: record.source,
        tool: record.tool,
        operation: record.operation,
        path: record.path,
        previousPath: record.previousPath,
        commitSha: null,
        isAmend: null,
        filesChanged: null,
        linesAdded: record.linesAdded,
        linesRemoved: record.linesRemoved,
        lineStatus: record.lineStatus,
        partial: record.lineStatus !== "measured",
        role: record.role,
        provider: record.provider,
        model: record.model,
        commitActorRole: null,
        commitActorProvider: null,
        attribution: null,
        sessionId: record.sessionId,
        taskId: record.taskId,
        parentSessionId: record.parentSessionId,
        goalId: record.goalId
    };
}

/**
Query and aggregate source-confirmed file-change and commit attribution
for a session, delegated task window, goal, workspace, agent, or fleet range.
*/
export function queryChangeAttribution(query: ChangeAttributionQuery): SessionChangeAttributionReport {
    const ledger = readChangeAttributionLedger(query.codexHome);
    const observedAt = new Date().toISOString();
    const limit = Math.min(Math.max(1, query.limit ?? CHANGE_ATTRIBUTION_PAGE_DEFAULT), CHANGE_ATTRIBUTION_PAGE_LIMIT);
    const offset = Math.max(0, query.offset ?? 0);

    const coverage: ChangeAttributionCoverage = {
        status: ledger.status,
        capturedPaths: [...CHANGE_ATTRIBUTION_CAPTURED_PATHS],
        gaps: [...CHANGE_ATTRIBUTION_KNOWN_GAPS, ...ledger.extraGaps],
        observedAt,
        truncated: ledger.truncated
    };

    if (ledger.status === "unavailable") {
        return {
            schema: CHANGE_ATTRIBUTION_REPORT_SCHEMA,
            coverage,
            direct: emptyChangeAttributionScopeCounts(),
            inclusive: emptyChangeAttributionScopeCounts(),
            delegated: emptyChangeAttributionScopeCounts(),
            eventsPage: { items: [], total: 0, offset, limit, hasMore: false }
        };
    }

    const commonFilters = {
        workspace: normalizeFilterValues(query.workspace),
        role: normalizeFilterValues(query.role),
        provider: normalizeFilterValues(query.provider),
        model: normalizeFilterValues(query.model),
        goalId: query.goalId?.trim() || null,
        sinceMs: parseFiniteTimestamp(query.since),
        untilMs: parseFiniteTimestamp(query.until)
    };

    const matched: MatchedRecord[] = [];
    const directRecords: ChangeAttributionLedgerRecord[] = [];
    const delegatedRecords: ChangeAttributionLedgerRecord[] = [];
    const inclusiveRecords: ChangeAttributionLedgerRecord[] = [];

    for (const record of ledger.records) {
        if (!matchesCommonFilters(record, commonFilters)) continue;
        const relation = resolveScopeRelation(record, query);
        if (!relation) continue;
        matched.push({ record, relation });
        inclusiveRecords.push(record);
        if (relation === "direct") directRecords.push(record);
        else delegatedRecords.push(record);
    }

    matched.sort((a, b) => compareStrings(b.record.timestamp, a.record.timestamp) || compareStrings(a.record.eventId, b.record.eventId));
    const pageItems = matched.slice(offset, offset + limit).map(toEvidenceItem);

    return {
        schema: CHANGE_ATTRIBUTION_REPORT_SCHEMA,
        coverage,
        direct: aggregateRecords(directRecords),
        inclusive: aggregateRecords(inclusiveRecords),
        delegated: aggregateRecords(delegatedRecords),
        eventsPage: {
            items: pageItems,
            total: matched.length,
            offset,
            limit,
            hasMore: offset + pageItems.length < matched.length
        }
    };
}
