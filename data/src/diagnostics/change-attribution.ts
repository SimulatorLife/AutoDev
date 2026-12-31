/**
Bounded reader and scoped aggregator for source-confirmed file-change and
commit-creation attribution evidence.

Reads `$CODEX_HOME/run/change-attribution.jsonl` (and rotated `.1.jsonl` when
present) with private-file validation, deduplicates retries/replays by eventId
and commit SHA, preserves direct vs delegated vs inclusive lineage without
double-counting distinct files, and reports explicit coverage and
partial/unavailable line-measurement semantics.
*/

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, type Stats } from "node:fs";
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
    hasModeBits,
    type SessionChangeAttributionReport
} from "@simulatorlife/autodev-core";

const LEDGER_FILENAME = "change-attribution.jsonl";
const LEDGER_ROTATED_FILENAME = "change-attribution.1.jsonl";
/**
For each file. The writer rotates a ledger once it has passed 8 MiB, so a
rotated one is always a little larger than that.
*/
const MAX_LEDGER_READ_BYTES = 16 * 1024 * 1024;
const MAX_PARSED_RECORDS = 50_000;
const MAX_BREAKDOWN_ROWS = 64;

interface LedgerReadResult {
    readonly status: "observed" | "partial" | "unavailable";
    readonly records: readonly ChangeAttributionLedgerRecord[];
    readonly truncated: boolean;
    readonly extraGaps: readonly string[];
}

function readPrivateLedgerFile(file: string): {
    readonly status: "ok" | "missing" | "unreadable";
    readonly text: string;
    readonly truncated: boolean;
} {
    if (!existsSync(file)) return { status: "missing", text: "", truncated: false };
    let descriptor: number;
    let before: Stats;
    try {
        before = lstatSync(file);
        if (!before.isFile()) return { status: "unreadable", text: "", truncated: false };
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return { status: "unreadable", text: "", truncated: false };
    }
    try {
        const stat = fstatSync(descriptor);
        if (
            !stat.isFile() ||
            stat.dev !== before.dev ||
            stat.ino !== before.ino ||
            stat.nlink !== 1 ||
            hasModeBits(stat.mode, 0o077, process.platform)
        ) {
            return { status: "unreadable", text: "", truncated: false };
        }
        const raw = readFileSync(descriptor, "utf8");
        if (Buffer.byteLength(raw, "utf8") > MAX_LEDGER_READ_BYTES) {
            const slice = raw.slice(-MAX_LEDGER_READ_BYTES);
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

function unavailableLedger(gap: string): LedgerReadResult {
    return {
        status: "unavailable",
        records: [],
        truncated: false,
        extraGaps: [gap]
    };
}

interface ParsedLedger {
    readonly records: ChangeAttributionLedgerRecord[];
    readonly truncated: boolean;
    readonly malformedLines: number;
}

/**
Parse the ledger text into validated records, dropping retries, replays and
malformed lines.
*/
function parseLedgerRecords(combinedText: string, isRotatedTruncated: boolean, isCurrentTruncated: boolean): ParsedLedger {
    const seenEventIds = new Set<string>();
    const seenCommits = new Set<string>();
    const records: ChangeAttributionLedgerRecord[] = [];
    let isTruncated = isRotatedTruncated || isCurrentTruncated;
    let malformedLines = 0;

    for (const line of combinedText.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        if (records.length >= MAX_PARSED_RECORDS) {
            isTruncated = true;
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

    return { records, truncated: isTruncated, malformedLines };
}

export function readChangeAttributionLedger(codexHome: string): LedgerReadResult {
    const runDirectory = path.join(codexHome, "run");
    const rotated = readPrivateLedgerFile(path.join(runDirectory, LEDGER_ROTATED_FILENAME));
    const current = readPrivateLedgerFile(path.join(runDirectory, LEDGER_FILENAME));

    if (current.status === "unreadable" || rotated.status === "unreadable") {
        return unavailableLedger("change_attribution_ledger_unreadable");
    }

    if (current.status === "missing" && rotated.status === "missing") {
        return unavailableLedger("change_attribution_ledger_missing");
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

    const { records, truncated, malformedLines } = parseLedgerRecords(combinedText, rotated.truncated, current.truncated);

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

function hasMatchingCommonFilters(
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

/**
Resolve the relation of a record to a task window: the worker session's own
records are direct, its descendants' records are delegated, and anything else
is out of scope.
*/
function resolveTaskWindowRelation(
    record: ChangeAttributionLedgerRecord,
    taskWindow: ChangeAttributionTaskWindow
): ChangeAttributionScopeRelation | null {
    const startMs = parseFiniteTimestamp(taskWindow.startedAt);
    const endMs = parseFiniteTimestamp(taskWindow.endedAt);
    const descendantSessions = new Set(taskWindow.descendantSessionIds);
    const descendantTasks = new Set(taskWindow.descendantTaskIds);

    if (record.taskId) {
        if (record.taskId === taskWindow.taskId) return "direct";
        if (descendantTasks.has(record.taskId)) return "delegated";
        return null;
    }
    if (record.sessionId && record.sessionId === taskWindow.workerSession && isTimestampWithin(record.timestamp, startMs, endMs)) {
        return "direct";
    }
    if (record.sessionId && descendantSessions.has(record.sessionId)) return "delegated";
    return null;
}

/**
Resolve the relation of a record to a goal: a goal's own records are direct,
and a record from another session inside the goal is delegated.
*/
function resolveGoalRelation(record: ChangeAttributionLedgerRecord, query: ChangeAttributionQuery): ChangeAttributionScopeRelation | null {
    if (record.goalId !== query.goalId) return null;
    // If a sessionId is also provided, distinguish direct vs delegated; otherwise direct.
    if (query.sessionId && record.sessionId && record.sessionId !== query.sessionId) return "delegated";
    return "direct";
}

/**
Resolve the relation of a record to a session scope: the named session and
its direct session ids are direct, the delegated session and task ids are
delegated, and anything else is out of scope.
*/
function resolveSessionRelation(record: ChangeAttributionLedgerRecord, query: ChangeAttributionQuery): ChangeAttributionScopeRelation | null {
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

function resolveScopeRelation(record: ChangeAttributionLedgerRecord, query: ChangeAttributionQuery): ChangeAttributionScopeRelation | null {
    if (query.taskWindow) {
        return resolveTaskWindowRelation(record, query.taskWindow);
    }

    if (query.goalId) {
        return resolveGoalRelation(record, query);
    }

    if (query.sessionId || (query.directSessionIds && query.directSessionIds.length > 0)) {
        return resolveSessionRelation(record, query);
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

    private key(repositoryDigest: string, relativePath: string): string {
        return `${repositoryDigest}:${relativePath}`;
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

    register(repositoryDigest: string, relativePath: string, previousPath: string | null): string {
        const targetKey = this.key(repositoryDigest, relativePath);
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

    canonical(repositoryDigest: string, relativePath: string): string {
        const targetKey = this.key(repositoryDigest, relativePath);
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

/**
The four file-status buckets the aggregate counts. A commit file status and a
file mutation operation both land in exactly one of them.
*/
type FileStatusBucket = "added" | "modified" | "deleted" | "renamed";

interface WorkspaceBucket {
    readonly commits: Set<string>;
    readonly files: Set<string>;
    mutationEvents: number;
    readonly lines: LineAccumulator;
}

interface ActorBucket {
    readonly role: string | null;
    readonly provider: string | null;
    readonly model: string | null;
    readonly commits: Set<string>;
    readonly files: Set<string>;
    mutationEvents: number;
    readonly lines: LineAccumulator;
}

/**
The whole aggregate's mutable state, so the helpers that fold one record at a
time share one owner instead of threading a dozen containers through calls.
*/
interface ScopeAggregation {
    readonly tracker: RepositoryFileIdentityTracker;
    readonly distinctTouched: Set<string>;
    readonly filesAdded: Set<string>;
    readonly filesModified: Set<string>;
    readonly filesDeleted: Set<string>;
    readonly filesRenamed: Set<string>;
    readonly latestMutationAt: Map<string, number>;
    readonly latestCommitAt: Map<string, number>;
    readonly committedFiles: Set<string>;
    readonly lines: LineAccumulator;
    readonly workspaceBuckets: Map<string, WorkspaceBucket>;
    readonly actorBuckets: Map<string, ActorBucket>;
}

function createScopeAggregation(): ScopeAggregation {
    return {
        tracker: new RepositoryFileIdentityTracker(),
        distinctTouched: new Set<string>(),
        filesAdded: new Set<string>(),
        filesModified: new Set<string>(),
        filesDeleted: new Set<string>(),
        filesRenamed: new Set<string>(),
        latestMutationAt: new Map<string, number>(),
        latestCommitAt: new Map<string, number>(),
        committedFiles: new Set<string>(),
        lines: { added: 0, removed: 0, measuredCount: 0, unmeasuredCount: 0 },
        workspaceBuckets: new Map<string, WorkspaceBucket>(),
        actorBuckets: new Map<string, ActorBucket>()
    };
}

function getWorkspaceBucket(buckets: Map<string, WorkspaceBucket>, workspaceKey: string | null): WorkspaceBucket {
    const key = workspaceKey ?? "unattributed";
    let bucket = buckets.get(key);
    if (!bucket) {
        bucket = {
            commits: new Set<string>(),
            files: new Set<string>(),
            mutationEvents: 0,
            lines: { added: 0, removed: 0, measuredCount: 0, unmeasuredCount: 0 }
        };
        buckets.set(key, bucket);
    }
    return bucket;
}

function getActorBucket(buckets: Map<string, ActorBucket>, role: string | null, provider: string | null, model: string | null): ActorBucket {
    const key = JSON.stringify([role, provider, model]);
    let bucket = buckets.get(key);
    if (!bucket) {
        bucket = {
            role,
            provider,
            model,
            commits: new Set<string>(),
            files: new Set<string>(),
            mutationEvents: 0,
            lines: { added: 0, removed: 0, measuredCount: 0, unmeasuredCount: 0 }
        };
        buckets.set(key, bucket);
    }
    return bucket;
}

/**
The status bucket a file mutation operation belongs to. A directory creation
touches no file, so it belongs to none.
*/
function mutationFileStatus(operation: FileMutationAttributionRecord["operation"]): FileStatusBucket | null {
    if (operation === "created" || operation === "copied") return "added";
    if (operation === "modified") return "modified";
    if (operation === "deleted") return "deleted";
    if (operation === "renamed") return "renamed";
    return null;
}

function recordFileStatus(aggregation: ScopeAggregation, canonical: string, status: FileStatusBucket): void {
    if (status === "added") aggregation.filesAdded.add(canonical);
    else if (status === "modified") aggregation.filesModified.add(canonical);
    else if (status === "deleted") aggregation.filesDeleted.add(canonical);
    else aggregation.filesRenamed.add(canonical);
}

/**
Register every path identity before counting, so a rename collapses both of
its paths into one file identity regardless of the order the records arrived
in.
*/
function registerFileIdentities(records: readonly ChangeAttributionLedgerRecord[], tracker: RepositoryFileIdentityTracker): void {
    for (const record of records) {
        if (record.kind === "file_mutation") {
            if (record.operation === "directory_created") continue;
            tracker.register(record.repositoryRootDigest, record.path, record.operation === "renamed" ? record.previousPath : null);
        } else {
            for (const file of record.files) {
                tracker.register(record.repositoryRootDigest, file.path, file.status === "renamed" ? file.previousPath : null);
            }
        }
    }
}

/**
Split the ledger into the unique commits and the file mutations.
*/
function partitionRecords(records: readonly ChangeAttributionLedgerRecord[]): {
    readonly commitsByKey: Map<string, CommitAttributionRecord>;
    readonly mutations: FileMutationAttributionRecord[];
} {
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
    return { commitsByKey, mutations };
}

function aggregateMutations(aggregation: ScopeAggregation, mutations: readonly FileMutationAttributionRecord[]): void {
    for (const mutation of mutations) {
        const workspaceBucket = getWorkspaceBucket(aggregation.workspaceBuckets, mutation.workspaceKey);
        const actorBucket = getActorBucket(aggregation.actorBuckets, mutation.role, mutation.provider, mutation.model);
        workspaceBucket.mutationEvents += 1;
        actorBucket.mutationEvents += 1;

        const status = mutationFileStatus(mutation.operation);
        if (status === null) continue;

        const canonical = aggregation.tracker.canonical(mutation.repositoryRootDigest, mutation.path);
        aggregation.distinctTouched.add(canonical);
        workspaceBucket.files.add(canonical);
        actorBucket.files.add(canonical);

        const timestamp = Date.parse(mutation.timestamp);
        if (Number.isFinite(timestamp)) {
            const previous = aggregation.latestMutationAt.get(canonical);
            if (previous === undefined || timestamp > previous) aggregation.latestMutationAt.set(canonical, timestamp);
        }

        recordFileStatus(aggregation, canonical, status);

        const isMeasured = mutation.lineStatus === "measured";
        recordLineMeasurement(aggregation.lines, mutation.linesAdded, mutation.linesRemoved, isMeasured);
        recordLineMeasurement(workspaceBucket.lines, mutation.linesAdded, mutation.linesRemoved, isMeasured);
        recordLineMeasurement(actorBucket.lines, mutation.linesAdded, mutation.linesRemoved, isMeasured);
    }
}

/**
Fold one commit's line totals into the aggregate line counters.
*/
function foldCommitLines(
    aggregation: ScopeAggregation,
    workspaceBucket: WorkspaceBucket,
    actorBucket: ActorBucket,
    commit: CommitAttributionRecord
): void {
    const isComplete = !commit.partial;
    recordLineMeasurement(aggregation.lines, commit.linesAdded, commit.linesRemoved, isComplete);
    recordLineMeasurement(workspaceBucket.lines, commit.linesAdded, commit.linesRemoved, isComplete);
    recordLineMeasurement(actorBucket.lines, commit.linesAdded, commit.linesRemoved, isComplete);
}

function aggregateCommits(aggregation: ScopeAggregation, commitsByKey: ReadonlyMap<string, CommitAttributionRecord>, mutationCount: number): number {
    let partialCommits = 0;
    for (const commit of commitsByKey.values()) {
        if (commit.partial) partialCommits += 1;
        const commitKey = `${commit.repositoryRootDigest}:${commit.commitSha}`;
        const workspaceBucket = getWorkspaceBucket(aggregation.workspaceBuckets, commit.workspaceKey);
        const actorRole = commit.commitActorRole ?? commit.role;
        const actorProvider = commit.commitActorProvider ?? commit.provider;
        const actorBucket = getActorBucket(aggregation.actorBuckets, actorRole, actorProvider, commit.model);
        workspaceBucket.commits.add(commitKey);
        actorBucket.commits.add(commitKey);

        const timestamp = Date.parse(commit.timestamp);
        for (const file of commit.files) {
            const canonical = aggregation.tracker.canonical(commit.repositoryRootDigest, file.path);
            aggregation.committedFiles.add(canonical);
            aggregation.distinctTouched.add(canonical);
            workspaceBucket.files.add(canonical);
            actorBucket.files.add(canonical);

            if (Number.isFinite(timestamp)) {
                const previous = aggregation.latestCommitAt.get(canonical);
                if (previous === undefined || timestamp > previous) aggregation.latestCommitAt.set(canonical, timestamp);
            }

            recordFileStatus(aggregation, canonical, file.status);
        }

        // Only fold commit line totals into the aggregate line accumulator when
        // no file mutations were recorded for this scope, OR when the commit itself
        // is partial (which makes total lines partial/unavailable). Avoids
        // double-counting lines from both a file edit AND its subsequent commit.
        if (mutationCount === 0 || commit.partial) {
            foldCommitLines(aggregation, workspaceBucket, actorBucket, commit);
        }
    }
    return partialCommits;
}

/**
The number of touched files whose newest change is not yet in a commit.
*/
function countUncommittedFilesTouched(aggregation: ScopeAggregation): number {
    let uncommittedFilesTouched = 0;
    for (const [canonical, mutatedAt] of aggregation.latestMutationAt) {
        const committedAt = aggregation.latestCommitAt.get(canonical);
        if (committedAt === undefined || mutatedAt > committedAt) {
            uncommittedFilesTouched += 1;
        }
    }
    return uncommittedFilesTouched;
}

function buildWorkspaceBreakdown(aggregation: ScopeAggregation): ChangeAttributionWorkspaceBreakdown[] {
    return Array.from(aggregation.workspaceBuckets, ([workspaceKey, bucket]) => {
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
}

function buildActorBreakdown(aggregation: ScopeAggregation): ChangeAttributionActorBreakdown[] {
    return Array.from(aggregation.actorBuckets.values(), (bucket) => {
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
}

/**
Concurrent calls settle out of order, so the ledger's first line need not be
its earliest change.
*/
function earliestTimestamp(records: readonly { readonly timestamp: string }[]): string | null {
    let earliest: string | null = null;
    for (const { timestamp } of records) {
        if (earliest === null || Date.parse(timestamp) < Date.parse(earliest)) earliest = timestamp;
    }
    return earliest;
}

function aggregateRecords(records: readonly ChangeAttributionLedgerRecord[]): ChangeAttributionScopeCounts {
    if (records.length === 0) return emptyChangeAttributionScopeCounts();

    const aggregation = createScopeAggregation();
    registerFileIdentities(records, aggregation.tracker);
    const { commitsByKey, mutations } = partitionRecords(records);

    aggregateMutations(aggregation, mutations);
    const partialCommits = aggregateCommits(aggregation, commitsByKey, mutations.length);

    const totalLines = finalizeLines(aggregation.lines);

    return {
        commits: commitsByKey.size,
        partialCommits,
        distinctFilesTouched: aggregation.distinctTouched.size,
        mutationEvents: mutations.length,
        firstMutationAt: earliestTimestamp(mutations),
        filesAdded: aggregation.filesAdded.size,
        filesModified: aggregation.filesModified.size,
        filesDeleted: aggregation.filesDeleted.size,
        filesRenamed: aggregation.filesRenamed.size,
        linesAdded: totalLines.linesAdded,
        linesRemoved: totalLines.linesRemoved,
        lineMeasurementStatus: totalLines.lineMeasurementStatus,
        committedFilesChanged: aggregation.committedFiles.size,
        uncommittedFilesTouched: countUncommittedFilesTouched(aggregation),
        byWorkspace: buildWorkspaceBreakdown(aggregation),
        byActor: buildActorBreakdown(aggregation)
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

    const gaps = [...CHANGE_ATTRIBUTION_KNOWN_GAPS, ...ledger.extraGaps];
    const status: ChangeAttributionCoverage["status"] =
        ledger.status === "unavailable" ? "unavailable" : ledger.status === "partial" || gaps.length > 0 ? "partial" : "observed";
    const coverage: ChangeAttributionCoverage = {
        status,
        capturedPaths: [...CHANGE_ATTRIBUTION_CAPTURED_PATHS],
        gaps,
        observedAt,
        retainedSince: earliestTimestamp(ledger.records),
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
        if (!hasMatchingCommonFilters(record, commonFilters)) continue;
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
