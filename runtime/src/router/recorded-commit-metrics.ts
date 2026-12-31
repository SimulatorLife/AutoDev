/**
Counts the commits the shared gateway recorded.

An agent that commits through the gateway's `git_commit` tool need not be in a
turn the Router owns: an orchestrator working in its own client never is. The
gateway proves each such commit and appends it to the change-attribution
ledger; the Router, the one producer of the `autodev.git.*` counters, reads the
new records from there. The per-commit claim keeps a commit the Router also
observed at a turn boundary from being counted twice.
*/
import { closeSync, fstatSync } from "node:fs";

import { changeAttributionLedgerRecordSchema, type CommitAttributionRecord } from "@simulatorlife/autodev-core";
import { type AppendedLinesCursor, fileIdentity, readAppendedLinesFrom } from "@simulatorlife/autodev-data/files";

import { changeAttributionLedgerPath, openPrivateLedgerForRead, rotatedChangeAttributionLedgerPath } from "../telemetry/change-attribution-ledger.ts";
import type { RecordGitCommit, RecordGitCommitOptions } from "../telemetry/git-change-metrics.ts";

/**
A counter carries the time it is read, not the time of the commit, so a record
the Router was not there to read is only counted while it is still recent.
*/
const MAX_RECORD_AGE_MS = 60 * 60_000;
const COMMIT_RECORD_MARKER = '"kind":"git_commit"';
/**
A commit record names at most 100 files, each with two bounded paths.
*/
const MAX_RECORD_BYTES = 1024 * 1024;

/**
Commits the counters may be missing, by cause.

`ledger_replaced`: the ledger rotated past the place last read, so records
in between may be gone. `record_oversized`: a line too long to be a record
was skipped. `recording_unavailable`: a commit could not be claimed or
emitted and will be offered again. `record_expired`: such a commit grew too
old to be placed in time.
*/
export type RecordedCommitGap = "ledger_replaced" | "record_oversized" | "recording_unavailable" | "record_expired";

export interface RecordedCommitCounterOptions {
    readonly now?: () => number;
    readonly reportGap?: (gap: RecordedCommitGap) => void;
    readonly openLedger?: (file: string) => number | null;
}

interface OpenLedger {
    readonly fd: number;
    readonly identity: string;
}

/**
The retained ledger files, oldest first.

The ledger rotates by renaming, so the previous file is looked up again after
the current one is open: a rotation in between leaves the file that was
current under the previous name, and all three are read in order.
*/
function openLedgers(open: (file: string) => number | null): OpenLedger[] {
    const oldest = open(rotatedChangeAttributionLedgerPath());
    const current = open(changeAttributionLedgerPath());
    const previous = open(rotatedChangeAttributionLedgerPath());
    const ledgers: OpenLedger[] = [];
    for (const fd of [oldest, previous, current]) {
        if (fd === null) continue;
        const identity = fileIdentity(fstatSync(fd));
        if (ledgers.some((ledger) => ledger.identity === identity)) closeSync(fd);
        else ledgers.push({ fd, identity });
    }
    return ledgers;
}

function parseCommitRecord(line: string): CommitAttributionRecord | null {
    if (!line.includes(COMMIT_RECORD_MARKER)) return null;
    try {
        const { data } = changeAttributionLedgerRecordSchema.safeParse(JSON.parse(line));
        return data?.kind === "git_commit" ? data : null;
    } catch {
        return null;
    }
}

function recordOptions(record: CommitAttributionRecord): RecordGitCommitOptions {
    return {
        commit: record.commitSha,
        filesChanged: record.filesChanged,
        filesAdded: record.filesAdded,
        filesDeleted: record.filesDeleted,
        // A partial commit has no line totals, and is reported as partial.
        linesAdded: record.linesAdded ?? 0,
        linesRemoved: record.linesRemoved ?? 0,
        partial: record.partial,
        workspace: { key: record.workspaceKey },
        role: record.commitActorRole,
        provider: record.commitActorProvider,
        model: null,
        actorFromCommitIdentity: true
    };
}

/**
A reader that counts each commit appended to the ledger since its last call.
Commits without an AutoDev identity are not agent output and are left out.
*/
export function createRecordedCommitCounter(
    recordGitCommit: RecordGitCommit,
    { now = Date.now, reportGap = () => {}, openLedger = openPrivateLedgerForRead }: RecordedCommitCounterOptions = {}
): () => void {
    const position: { cursor: AppendedLinesCursor | null; isWaiting: boolean } = { cursor: null, isWaiting: false };

    /**
    Count the commit on one line. False leaves the line to be read again.
    */
    const didCountLine = (line: string): boolean => {
        const record = parseCommitRecord(line);
        if (record?.attribution !== "commit_identity") return true;
        if (now() - Date.parse(record.timestamp) > MAX_RECORD_AGE_MS) {
            if (position.isWaiting) reportGap("record_expired");
            return true;
        }
        const isUnavailable = recordGitCommit(recordOptions(record)) === "unavailable";
        if (isUnavailable && !position.isWaiting) reportGap("recording_unavailable");
        position.isWaiting = isUnavailable;
        return !isUnavailable;
    };

    const countNewRecords = (ledgers: readonly OpenLedger[]): void => {
        const from = position.cursor;
        const resumeAt = ledgers.findIndex(({ identity }) => identity === from?.identity);
        if (from && resumeAt === -1 && ledgers.length > 0) reportGap("ledger_replaced");
        const unread = ledgers.slice(Math.max(resumeAt, 0));
        for (const { fd, identity } of unread) {
            const isResuming = identity === from?.identity;
            const read = readAppendedLinesFrom(fd, isResuming ? from : null, didCountLine, MAX_RECORD_BYTES);
            position.cursor = read.cursor;
            if (isResuming && !read.wasResumed) reportGap("ledger_replaced");
            if (read.oversizedLines > 0) reportGap("record_oversized");
            if (read.wasStopped) return;
        }
    };

    return () => {
        const ledgers = openLedgers(openLedger);
        try {
            countNewRecords(ledgers);
        } finally {
            for (const { fd } of ledgers) closeSync(fd);
        }
    };
}
