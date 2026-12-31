/**
Counts the commits the shared gateway recorded.

An agent that commits through the gateway's `git_commit` tool need not be in a
turn the Router owns: an orchestrator working in its own client never is. The
gateway proves each such commit and appends it to the change-attribution
ledger; the Router, the one producer of the `autodev.git.*` counters, reads the
new records from there. The per-commit claim keeps a commit the Router also
observed at a turn boundary from being counted twice.
*/
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";

import { changeAttributionLedgerRecordSchema, type CommitAttributionRecord } from "@simulatorlife/autodev-core";
import PQueue from "p-queue";

import { changeAttributionLedgerPath, rotatedChangeAttributionLedgerPath } from "../telemetry/change-attribution-ledger.ts";
import type { RecordGitCommitOptions } from "../telemetry/git-change-metrics.ts";

/**
A counter carries the time it is read, not the time of the commit, so a record
the Router was not there to read is only counted while it is still recent.
*/
const MAX_RECORD_AGE_MS = 60 * 60_000;
const COMMIT_RECORD_MARKER = '"kind":"git_commit"';
const NEWLINE = 10;

interface LedgerCursor {
    readonly inode: number;
    readonly offset: number;
}

async function openLedger(file: string): Promise<FileHandle | null> {
    try {
        return await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return null;
    }
}

/**
The complete lines after `cursor`, when the open file is the one it points into.
*/
async function readNewLines(ledger: FileHandle, cursor: LedgerCursor | null): Promise<{ readonly lines: string[]; readonly cursor: LedgerCursor }> {
    const stats = await ledger.stat();
    const offset = cursor?.inode === stats.ino && cursor.offset <= stats.size ? cursor.offset : 0;
    if (!stats.isFile() || stats.size === offset) return { lines: [], cursor: { inode: stats.ino, offset } };
    const { buffer, bytesRead } = await ledger.read(Buffer.alloc(stats.size - offset), 0, stats.size - offset, offset);
    const end = buffer.subarray(0, bytesRead).lastIndexOf(NEWLINE) + 1;
    return { lines: buffer.toString("utf8", 0, end).split("\n"), cursor: { inode: stats.ino, offset: offset + end } };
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
    didRecordGitCommit: (options: RecordGitCommitOptions) => boolean,
    { now = Date.now }: { readonly now?: () => number } = {}
): () => Promise<void> {
    const countNewRecords = async (ledger: FileHandle, from: LedgerCursor | null): Promise<LedgerCursor> => {
        const { lines, cursor } = await readNewLines(ledger, from);
        for (const line of lines) {
            const record = parseCommitRecord(line);
            if (record?.attribution !== "commit_identity" || now() - Date.parse(record.timestamp) > MAX_RECORD_AGE_MS) continue;
            didRecordGitCommit(recordOptions(record));
        }
        return cursor;
    };

    /**
    The ledger rotates by renaming, so a cursor may point into the previous file.
    */
    const finishRotatedLedger = async (from: LedgerCursor): Promise<void> => {
        const rotated = await openLedger(rotatedChangeAttributionLedgerPath());
        if (!rotated) return;
        try {
            const { ino } = await rotated.stat();
            if (ino === from.inode) await countNewRecords(rotated, from);
        } finally {
            await rotated.close();
        }
    };

    const readLedger = async (from: LedgerCursor | null): Promise<LedgerCursor | null> => {
        if (from !== null) await finishRotatedLedger(from);
        const current = await openLedger(changeAttributionLedgerPath());
        if (!current) return from;
        try {
            return await countNewRecords(current, from);
        } finally {
            await current.close();
        }
    };

    // Reads run one after another, so each starts where the last one ended.
    const reads = new PQueue({ concurrency: 1 });
    const position: { cursor: LedgerCursor | null } = { cursor: null };
    return () =>
        reads.add(async () => {
            const next = await readLedger(position.cursor);
            Object.assign(position, { cursor: next });
        });
}
