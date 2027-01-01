import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { promisify } from "node:util";

import type { CommitAttributionRecord } from "@simulatorlife/autodev-core";

import { createRecordedCommitCounter, type RecordedCommitCounterOptions, type RecordedCommitGap } from "../src/router/recorded-commit-metrics.ts";
import {
    appendChangeAttributionRecord,
    changeAttributionLedgerPath,
    openPrivateLedgerForRead,
    resetChangeAttributionCacheForTest,
    rotatedChangeAttributionLedgerPath
} from "../src/telemetry/change-attribution-ledger.ts";
import type { GitCommitRecordOutcome, RecordGitCommitOptions } from "../src/telemetry/git-change-metrics.ts";
import { claimGitCommit, resetGitCommitClaimsForTest } from "../src/telemetry/git-commit-claims.ts";

const NOW = Date.parse("2026-12-31T12:00:00.000Z");
const DIGEST = "0123456789abcdef";
const sha = (character: string): string => character.repeat(40);

function commitRecord(commitSha: string, overrides: Partial<CommitAttributionRecord> = {}): CommitAttributionRecord {
    return {
        schema: "autodev-change-attribution-v1",
        eventId: `commit:${DIGEST}:${commitSha}`,
        kind: "git_commit",
        source: "mcp_commands",
        tool: "git_commit",
        timestamp: new Date(NOW - 1000).toISOString(),
        workspaceKey: "project-recorded",
        worktreeId: DIGEST,
        repositoryRootDigest: DIGEST,
        commitSha,
        parentSha: null,
        isAmend: false,
        filesChanged: 3,
        filesAdded: 1,
        filesModified: 1,
        filesDeleted: 1,
        filesRenamed: 0,
        linesAdded: 42,
        linesRemoved: 7,
        partial: false,
        files: [],
        commitActorRole: "orchestrator",
        commitActorProvider: "other",
        attribution: "commit_identity",
        sessionId: null,
        taskId: null,
        parentSessionId: null,
        goalId: null,
        role: "orchestrator",
        provider: null,
        model: null,
        requestId: null,
        clientSurface: "local",
        ...overrides
    };
}

function append(record: CommitAttributionRecord): void {
    assert.equal(appendChangeAttributionRecord(record), "written");
}

const rotateLedger = (): void => renameSync(changeAttributionLedgerPath(), rotatedChangeAttributionLedgerPath());

/**
A counter over the real ledger and claims. `sink` overrides what becomes of a
claimed commit; the default records it.
*/
function recordingCounter({
    sink = () => "recorded",
    ...options
}: RecordedCommitCounterOptions & { readonly sink?: () => GitCommitRecordOutcome } = {}) {
    const counted: RecordGitCommitOptions[] = [];
    const gaps: RecordedCommitGap[] = [];
    const count = createRecordedCommitCounter(
        (commit) => {
            const outcome = sink();
            if (outcome === "unavailable") return outcome;
            const claim = claimGitCommit(commit.commit);
            if (claim !== "claimed") return claim;
            if (outcome === "recorded") counted.push(commit);
            return outcome;
        },
        { now: () => NOW, reportGap: (gap) => void gaps.push(gap), ...options }
    );
    return { count, counted, gaps, commits: () => counted.map(({ commit }) => commit) };
}

beforeEach(() => {
    resetChangeAttributionCacheForTest();
    resetGitCommitClaimsForTest();
    rmSync(changeAttributionLedgerPath(), { force: true });
    rmSync(rotatedChangeAttributionLedgerPath(), { force: true });
});

test("a commit the gateway recorded is counted once, by whichever Router worker reads it first", () => {
    const current = recordingCounter();
    const draining = recordingCounter();
    current.count();
    append(commitRecord(sha("a")));

    current.count();
    current.count();
    draining.count();

    assert.deepEqual(current.counted, [
        {
            commit: sha("a"),
            filesChanged: 3,
            filesAdded: 1,
            filesDeleted: 1,
            linesAdded: 42,
            linesRemoved: 7,
            partial: false,
            workspace: { key: "project-recorded" },
            role: "orchestrator",
            provider: "other",
            model: null,
            actorFromCommitIdentity: true
        }
    ]);
    assert.deepEqual(draining.counted, []);
});

test("a commit counts under the provider of its call only when its identity names none", () => {
    const counter = recordingCounter();
    counter.count();
    append(commitRecord(sha("a"), { provider: "codex" }));
    append(commitRecord(sha("b"), { commitActorProvider: "claude", provider: "codex" }));
    counter.count();
    assert.deepEqual(
        counter.counted.map(({ provider }) => provider),
        ["codex", "claude"]
    );
});

test("commits appended around a ledger rotation are all counted", () => {
    const { count, commits, gaps } = recordingCounter();
    append(commitRecord(sha("a")));
    count();
    append(commitRecord(sha("b")));
    rotateLedger();
    append(commitRecord(sha("c")));

    count();
    assert.deepEqual(commits(), [sha("a"), sha("b"), sha("c")]);
    assert.deepEqual(gaps, []);
});

test("a worker that starts after a rotation counts the commits left in the previous ledger", () => {
    append(commitRecord(sha("a")));
    rotateLedger();
    append(commitRecord(sha("b")));

    const { count, commits } = recordingCounter();
    count();
    assert.deepEqual(commits(), [sha("a"), sha("b")]);
});

test("a rotation while the ledger files are being opened loses no commit", () => {
    const race = { isArmed: false };
    const { count, commits, gaps } = recordingCounter({
        openLedger: (file) => {
            const fd = openPrivateLedgerForRead(file);
            if (race.isArmed) {
                race.isArmed = false;
                rotateLedger();
                append(commitRecord(sha("c")));
            }
            return fd;
        }
    });
    append(commitRecord(sha("a")));
    count();
    append(commitRecord(sha("b")));
    race.isArmed = true;

    count();
    count();
    assert.deepEqual(commits(), [sha("a"), sha("b"), sha("c")]);
    assert.deepEqual(gaps, []);
});

test("a ledger that rotated past the last place read is reported, and what remains is counted", () => {
    const { count, commits, gaps } = recordingCounter();
    append(commitRecord(sha("a")));
    count();
    append(commitRecord(sha("b")));
    rotateLedger();
    append(commitRecord(sha("c")));
    rotateLedger();
    append(commitRecord(sha("d")));

    count();
    assert.deepEqual(commits(), [sha("a"), sha("c"), sha("d")]);
    assert.deepEqual(gaps, ["ledger_replaced"]);
});

test("a commit that could not be recorded is offered again by the same reader, until it is too old", () => {
    const clock = { now: NOW };
    const state: { outcome: GitCommitRecordOutcome } = { outcome: "unavailable" };
    const { count, commits, gaps } = recordingCounter({ now: () => clock.now, sink: () => state.outcome });
    append(commitRecord(sha("a")));
    append(commitRecord(sha("b")));
    count();
    count();
    assert.deepEqual(commits(), []);
    assert.deepEqual(gaps, ["recording_unavailable"]);

    state.outcome = "recorded";
    count();
    count();
    assert.deepEqual(commits(), [sha("a"), sha("b")]);

    state.outcome = "unavailable";
    append(commitRecord(sha("c")));
    count();
    clock.now += 2 * 60 * 60_000;
    state.outcome = "recorded";
    append(commitRecord(sha("d"), { timestamp: new Date(clock.now).toISOString() }));
    count();
    assert.deepEqual(commits(), [sha("a"), sha("b"), sha("d")]);
    assert.deepEqual(gaps, ["recording_unavailable", "recording_unavailable", "record_expired"]);
});

test("a commit only partly emitted is never offered again", () => {
    const state: { outcome: GitCommitRecordOutcome } = { outcome: "uncertain" };
    const { count, commits } = recordingCounter({ sink: () => state.outcome });
    append(commitRecord(sha("a")));
    count();
    state.outcome = "recorded";
    append(commitRecord(sha("b")));
    count();

    const restarted = recordingCounter();
    restarted.count();
    assert.deepEqual([commits(), restarted.commits()], [[sha("b")], []]);
});

test("an oversized line is skipped and reported, and a ledger others can read is not trusted", () => {
    const { count, commits, gaps } = recordingCounter();
    append(commitRecord(sha("a")));
    appendFileSync(changeAttributionLedgerPath(), `${"x".repeat(5 * 1024 * 1024)}\n`);
    append(commitRecord(sha("b")));
    count();
    assert.deepEqual(commits(), [sha("a"), sha("b")]);
    assert.deepEqual(gaps, ["record_oversized"]);

    append(commitRecord(sha("c")));
    if (process.platform === "win32") return;
    chmodSync(changeAttributionLedgerPath(), 0o644);
    count();
    assert.deepEqual(commits(), [sha("a"), sha("b")]);
});

test("operator commits and commits too old to place in time are left out, and a partial one stays partial", () => {
    const { count, counted } = recordingCounter();
    append(commitRecord(sha("a"), { attribution: "unattributed", commitActorRole: null, commitActorProvider: null }));
    append(commitRecord(sha("b"), { timestamp: new Date(NOW - 2 * 60 * 60_000).toISOString() }));
    append(commitRecord(sha("c"), { partial: true, linesAdded: null, linesRemoved: null }));

    count();
    assert.deepEqual(
        counted.map(({ commit, partial, linesAdded }) => ({ commit, partial, linesAdded })),
        [{ commit: sha("c"), partial: true, linesAdded: 0 }]
    );
});

test("processes racing for one commit agree on a single claim", async () => {
    const module_ = new URL("../src/telemetry/git-commit-claims.ts", import.meta.url).href;
    const program = `const { claimGitCommit } = await import(${JSON.stringify(module_)}); process.stdout.write(claimGitCommit(${JSON.stringify(sha("a"))}));`;
    const outcomes = await Promise.all(
        Array.from({ length: 4 }, async () => {
            const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", program]);
            return stdout;
        })
    );
    assert.equal(outcomes.filter((outcome) => outcome === "claimed").length, 1);
    assert.equal(outcomes.filter((outcome) => outcome === "duplicate").length, 3);
    assert.equal(claimGitCommit(sha("a")), "duplicate");
    assert.equal(claimGitCommit("../escape"), "invalid");
});

test("claims are kept while their commit could be seen again, however many commits follow", () => {
    const directory = path.join(path.dirname(changeAttributionLedgerPath()), "git-commit-claims");
    const claimMany = (from: number, to: number): void => {
        for (let index = from; index < to; index += 1) writeFileSync(path.join(directory, index.toString(16).padStart(40, "0")), "");
    };
    mkdirSync(directory, { recursive: true });
    const now = Date.now();
    assert.equal(claimGitCommit(sha("a"), now), "claimed");
    claimMany(0, 4096);
    assert.equal(claimGitCommit(sha("b"), now), "claimed");
    assert.equal(claimGitCommit(sha("a"), now), "duplicate");

    // A directory full of live claims refuses a new one rather than evicting.
    claimMany(4096, 16_384);
    assert.equal(claimGitCommit(sha("c"), now), "unavailable");
    assert.equal(claimGitCommit(sha("a"), now), "duplicate");

    const later = now + 25 * 60 * 60_000;
    assert.equal(claimGitCommit(sha("c"), later), "claimed");
    assert.equal(claimGitCommit(sha("a"), later), "claimed");
});
