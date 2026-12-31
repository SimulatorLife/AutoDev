import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { renameSync, rmSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { promisify } from "node:util";

import type { CommitAttributionRecord } from "@simulatorlife/autodev-core";

import { createRecordedCommitCounter } from "../src/router/recorded-commit-metrics.ts";
import {
    appendChangeAttributionRecord,
    changeAttributionLedgerPath,
    resetChangeAttributionCacheForTest,
    rotatedChangeAttributionLedgerPath
} from "../src/telemetry/change-attribution-ledger.ts";
import type { RecordGitCommitOptions } from "../src/telemetry/git-change-metrics.ts";
import { didClaimGitCommit, resetGitCommitClaimsForTest } from "../src/telemetry/git-commit-claims.ts";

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

function recordingCounter(): { readonly count: () => Promise<void>; readonly counted: RecordGitCommitOptions[] } {
    const counted: RecordGitCommitOptions[] = [];
    const count = createRecordedCommitCounter(
        (options) => {
            if (!didClaimGitCommit(options.commit)) return false;
            counted.push(options);
            return true;
        },
        { now: () => NOW }
    );
    return { count, counted };
}

beforeEach(() => {
    resetChangeAttributionCacheForTest();
    resetGitCommitClaimsForTest();
    rmSync(changeAttributionLedgerPath(), { force: true });
    rmSync(rotatedChangeAttributionLedgerPath(), { force: true });
});

test("a commit the gateway recorded is counted once, by whichever Router worker reads it first", async () => {
    const current = recordingCounter();
    const draining = recordingCounter();
    await current.count();
    append(commitRecord(sha("a")));

    await current.count();
    await current.count();
    await draining.count();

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

test("commits appended around a ledger rotation are all counted", async () => {
    const { count, counted } = recordingCounter();
    append(commitRecord(sha("a")));
    await count();
    append(commitRecord(sha("b")));
    renameSync(changeAttributionLedgerPath(), rotatedChangeAttributionLedgerPath());
    append(commitRecord(sha("c")));

    await count();
    assert.deepEqual(
        counted.map(({ commit }) => commit),
        [sha("a"), sha("b"), sha("c")]
    );
});

test("operator commits and commits too old to place in time are left out, and a partial one stays partial", async () => {
    const { count, counted } = recordingCounter();
    append(commitRecord(sha("a"), { attribution: "unattributed", commitActorRole: null, commitActorProvider: null }));
    append(commitRecord(sha("b"), { timestamp: new Date(NOW - 2 * 60 * 60_000).toISOString() }));
    append(commitRecord(sha("c"), { partial: true, linesAdded: null, linesRemoved: null }));

    await count();
    assert.deepEqual(
        counted.map(({ commit, partial, linesAdded }) => ({ commit, partial, linesAdded })),
        [{ commit: sha("c"), partial: true, linesAdded: 0 }]
    );
});

test("processes racing for one commit agree on a single claim", async () => {
    const module_ = new URL("../src/telemetry/git-commit-claims.ts", import.meta.url).href;
    const program = `const { didClaimGitCommit } = await import(${JSON.stringify(module_)}); process.stdout.write(String(didClaimGitCommit(${JSON.stringify(sha("a"))})));`;
    const outcomes = await Promise.all(
        Array.from({ length: 4 }, async () => {
            const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", program]);
            return stdout;
        })
    );
    assert.equal(outcomes.filter((outcome) => outcome === "true").length, 1);
    assert.equal(didClaimGitCommit(sha("a")), false);
    assert.equal(didClaimGitCommit("../escape"), false);
});
