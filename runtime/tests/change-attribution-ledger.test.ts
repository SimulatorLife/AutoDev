import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    abortFilesystemMutationSnapshot,
    appendChangeAttributionRecord,
    type AuthenticatedAttributionContext,
    CHANGE_ATTRIBUTION_KNOWN_GAPS,
    changeAttributionLedgerPath,
    confirmFilesystemMutation,
    confirmGitCommitCommand,
    parseGitCommitStdoutSha,
    resetChangeAttributionCacheForTest,
    snapshotFilesystemMutation,
    snapshotGitCommitCommand
} from "../src/telemetry/change-attribution-ledger.ts";

function makeTemporaryDirectory(prefix: string): { readonly directory: string; readonly cleanup: () => void } {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    return {
        directory,
        cleanup: () => rmSync(directory, { recursive: true, force: true })
    };
}

function runGit(repository: string, argumentsList: readonly string[]): string {
    return execFileSync("git", ["-C", repository, ...argumentsList], {
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "AutoDev Worker (claude)",
            GIT_AUTHOR_EMAIL: "worker@autodev.local",
            GIT_COMMITTER_NAME: "AutoDev Worker (claude)",
            GIT_COMMITTER_EMAIL: "worker@autodev.local"
        }
    });
}

function initGitRepository(): { readonly repository: string; readonly cleanup: () => void } {
    const { directory, cleanup } = makeTemporaryDirectory("autodev-change-attr-git-");
    runGit(directory, ["init", "-b", "main"]);
    writeFileSync(path.join(directory, "base.txt"), "line1\nline2\n", "utf8");
    runGit(directory, ["add", "base.txt"]);
    runGit(directory, ["commit", "-m", "initial commit"]);
    return { repository: directory, cleanup };
}

function baseContext(overrides: Partial<AuthenticatedAttributionContext> = {}): AuthenticatedAttributionContext {
    return {
        workspaceKey: "AutoDev",
        sessionId: "session-alpha",
        role: "worker",
        provider: "claude",
        model: "claude-sonnet",
        requestId: "req-1",
        operationId: "transport-1:req-1",
        clientSurface: "cli",
        ...overrides
    };
}

test("concurrent filesystem mutations on the same target mark line counts unavailable while sequential edits measure exactly", async () => {
    resetChangeAttributionCacheForTest();
    const { repository, cleanup } = initGitRepository();
    try {
        const target = path.join(repository, "base.txt");
        const snapshotA = await snapshotFilesystemMutation(repository, "write_file", {
            path: "base.txt",
            content: "line1\nactor-a\nline2\n"
        });
        const snapshotB = await snapshotFilesystemMutation(repository, "write_file", {
            path: "base.txt",
            content: "line1\nactor-a\nactor-b\nline2\n"
        });
        assert.ok(snapshotA && snapshotB);

        writeFileSync(target, "line1\nactor-a\nactor-b\nline2\n", "utf8");

        const recordsA = confirmFilesystemMutation(snapshotA, baseContext({ sessionId: "session-a", operationId: "op-a" }), true);
        const recordsB = confirmFilesystemMutation(snapshotB, baseContext({ sessionId: "session-b", operationId: "op-b" }), true);
        assert.equal(recordsA.length, 1);
        assert.equal(recordsB.length, 1);
        assert.equal(recordsA[0]?.lineStatus, "unavailable");
        assert.equal(recordsA[0]?.linesAdded, null);
        assert.equal(recordsA[0]?.linesRemoved, null);
        assert.equal(recordsB[0]?.lineStatus, "unavailable");
        assert.equal(recordsB[0]?.linesAdded, null);
        assert.equal(recordsB[0]?.linesRemoved, null);

        // An aborted snapshot must release its concurrency lease cleanly.
        const abandoned = await snapshotFilesystemMutation(repository, "edit_file", { path: "base.txt" });
        assert.ok(abandoned);
        abortFilesystemMutationSnapshot(abandoned);

        const sequential = await snapshotFilesystemMutation(repository, "write_file", {
            path: "base.txt",
            content: "line1\nactor-a\nactor-b\nline2\nline3\n"
        });
        assert.ok(sequential);
        writeFileSync(target, "line1\nactor-a\nactor-b\nline2\nline3\n", "utf8");
        const sequentialRecords = confirmFilesystemMutation(sequential, baseContext({ operationId: "op-seq" }), true);
        assert.equal(sequentialRecords.length, 1);
        assert.equal(sequentialRecords[0]?.lineStatus, "measured");
        assert.equal(sequentialRecords[0]?.linesAdded, 1);
        assert.equal(sequentialRecords[0]?.linesRemoved, 0);
    } finally {
        cleanup();
    }
});

test("operation IDs stay deterministic across replay timestamps and deduplicate across restarts and failed writes", async () => {
    resetChangeAttributionCacheForTest();
    const { repository, cleanup: cleanupRepository } = initGitRepository();
    const { directory: codexHome, cleanup: cleanupHome } = makeTemporaryDirectory("autodev-change-attr-home-");
    try {
        const snapshot = await snapshotFilesystemMutation(repository, "write_file", { path: "new.txt" });
        assert.ok(snapshot);
        writeFileSync(path.join(repository, "new.txt"), "hello\nworld\n", "utf8");

        const context = baseContext({ operationId: "conn-1:req-42" });
        const firstRun = confirmFilesystemMutation(snapshot, context, true, "2026-12-08T10:00:00.000Z");
        const replayRun = confirmFilesystemMutation(snapshot, context, true, "2026-12-08T10:05:00.000Z");
        assert.equal(firstRun.length, 1);
        assert.equal(replayRun.length, 1);
        assert.equal(firstRun[0]?.eventId, replayRun[0]?.eventId);

        const record = firstRun[0]!;
        const ledgerFile = changeAttributionLedgerPath(codexHome);
        mkdirSync(path.dirname(ledgerFile), { recursive: true, mode: 0o700 });
        writeFileSync(ledgerFile, "", { mode: 0o644 });
        chmodSync(ledgerFile, 0o644);

        // Unsafe permissions must fail closed AND not poison the in-memory dedupe cache.
        assert.equal(appendChangeAttributionRecord(record, { codexHome }), "unavailable");
        chmodSync(ledgerFile, 0o600);
        assert.equal(appendChangeAttributionRecord(record, { codexHome }), "written");
        assert.equal(appendChangeAttributionRecord(record, { codexHome }), "duplicate");

        // Simulate process restart: persisted eventId must still be deduplicated.
        resetChangeAttributionCacheForTest();
        assert.equal(appendChangeAttributionRecord(replayRun[0]!, { codexHome }), "duplicate");

        const persistedLines = readFileSync(ledgerFile, "utf8").trim().split("\n");
        assert.equal(persistedLines.length, 1);
    } finally {
        cleanupRepository();
        cleanupHome();
    }
});

test("git_commit requires operation-to-object proof and attributes the exact commit even when HEAD advances concurrently", async () => {
    resetChangeAttributionCacheForTest();
    const { repository, cleanup } = initGitRepository();
    try {
        assert.equal(parseGitCommitStdoutSha("[main 1a2b3c4] Fix bug\n 1 file changed"), "1a2b3c4");
        assert.equal(parseGitCommitStdoutSha("[main (root-commit) abcdef1] Init"), "abcdef1");
        assert.equal(parseGitCommitStdoutSha("[detached HEAD 9876543] Detached"), "9876543");
        assert.equal(parseGitCommitStdoutSha("nothing to commit"), null);

        const snapshot = await snapshotGitCommitCommand(repository, "git_commit");
        assert.ok(snapshot);

        // Actor A commits C1 and captures its stdout.
        writeFileSync(path.join(repository, "actor-a.txt"), "from a\n", "utf8");
        runGit(repository, ["add", "actor-a.txt"]);
        const commitAStdout = runGit(repository, ["commit", "-m", "commit from actor A"]);
        const commitASha = runGit(repository, ["rev-parse", "HEAD"]).trim().toLowerCase();

        // Actor B concurrently commits C2, advancing HEAD before Actor A confirms.
        writeFileSync(path.join(repository, "actor-b.txt"), "from b\n", "utf8");
        runGit(repository, ["add", "actor-b.txt"]);
        runGit(repository, ["commit", "-m", "commit from actor B"]);
        const headSha = runGit(repository, ["rev-parse", "HEAD"]).trim().toLowerCase();
        assert.notEqual(commitASha, headSha);

        // Without stdout proof, confirmGitCommitCommand must fail closed instead of claiming HEAD (C2).
        const unproven = await confirmGitCommitCommand(snapshot, baseContext(), true, { stdout: "" });
        assert.equal(unproven, null);

        // With Actor A's stdout proof, confirmGitCommitCommand attributes C1 (not C2).
        const proven = await confirmGitCommitCommand(snapshot, baseContext(), true, { stdout: commitAStdout });
        assert.ok(proven);
        assert.equal(proven.commitSha, commitASha);
        assert.equal(proven.isAmend, false);
        assert.deepEqual(
            proven.files.map((file) => file.path),
            ["actor-a.txt"]
        );

        // Amend commit is verified via headBeforeParent.
        const amendSnapshot = await snapshotGitCommitCommand(repository, "git_commit");
        assert.ok(amendSnapshot);
        writeFileSync(path.join(repository, "actor-b.txt"), "from b amended\n", "utf8");
        runGit(repository, ["add", "actor-b.txt"]);
        const amendStdout = runGit(repository, ["commit", "--amend", "-m", "amended actor B"]);
        const amended = await confirmGitCommitCommand(amendSnapshot, baseContext(), true, { stdout: amendStdout });
        assert.ok(amended);
        assert.equal(amended.isAmend, true);
        assert.equal(amended.parentSha, amendSnapshot.headBeforeParent);

        // An unrelated commit SHA (parent matches neither headBefore nor headBeforeParent) fails closed.
        const unrelated = await confirmGitCommitCommand(amendSnapshot, baseContext(), true, { commitSha: snapshot.headBefore });
        assert.equal(unrelated, null);
    } finally {
        cleanup();
    }
});

test("ledger persistence rejects symlinks/hardlinks and rotates privately while preserving restart dedup", async () => {
    resetChangeAttributionCacheForTest();
    const { repository, cleanup: cleanupRepository } = initGitRepository();
    const { directory: codexHome, cleanup: cleanupHome } = makeTemporaryDirectory("autodev-change-attr-sec-");
    try {
        const makeRecord = async (fileName: string, operationId: string) => {
            const snapshot = await snapshotFilesystemMutation(repository, "write_file", { path: fileName });
            assert.ok(snapshot);
            writeFileSync(path.join(repository, fileName), `${fileName}\n`, "utf8");
            const records = confirmFilesystemMutation(snapshot, baseContext({ operationId }), true);
            assert.equal(records.length, 1);
            return records[0]!;
        };

        const record1 = await makeRecord("one.txt", "op-1");
        const record2 = await makeRecord("two.txt", "op-2");
        const ledgerFile = changeAttributionLedgerPath(codexHome);
        const runDirectory = path.dirname(ledgerFile);
        mkdirSync(runDirectory, { recursive: true, mode: 0o700 });

        // Reject symlinked ledger file.
        const decoy = path.join(codexHome, "decoy.jsonl");
        writeFileSync(decoy, "", { mode: 0o600 });
        symlinkSync(decoy, ledgerFile);
        assert.equal(appendChangeAttributionRecord(record1, { codexHome }), "unavailable");
        rmSync(ledgerFile);

        // Reject hardlinked ledger file.
        linkSync(decoy, ledgerFile);
        assert.equal(appendChangeAttributionRecord(record1, { codexHome }), "unavailable");
        rmSync(ledgerFile);

        // Write record1, then force rotation on record2 using a small maxLedgerBytes.
        assert.equal(appendChangeAttributionRecord(record1, { codexHome, maxLedgerBytes: 50 }), "written");
        assert.equal(appendChangeAttributionRecord(record2, { codexHome, maxLedgerBytes: 50 }), "written");

        const rotatedFile = path.join(runDirectory, "change-attribution.1.jsonl");
        assert.equal(statSync(ledgerFile).mode & 0o077, 0);
        assert.equal(statSync(rotatedFile).mode & 0o077, 0);

        // After simulated restart, record1 (now in .1.jsonl) and record2 (in current) are both deduplicated.
        resetChangeAttributionCacheForTest();
        assert.equal(appendChangeAttributionRecord(record1, { codexHome }), "duplicate");
        assert.equal(appendChangeAttributionRecord(record2, { codexHome }), "duplicate");

        // Explicit capture gaps are published for unsupported surfaces.
        assert.ok(CHANGE_ATTRIBUTION_KNOWN_GAPS.includes("workspace_mutation_commands_without_file_proof"));
        assert.ok(!(CHANGE_ATTRIBUTION_KNOWN_GAPS as readonly string[]).includes("async_task_backed_mcp_calls"));
        assert.ok(CHANGE_ATTRIBUTION_KNOWN_GAPS.includes("git_commit_output_without_object_proof"));
    } finally {
        cleanupRepository();
        cleanupHome();
    }
});

test("append_file and write_file attribution preserve no-op, measured, and cross-process race transitions", async () => {
    resetChangeAttributionCacheForTest();
    const { repository, cleanup } = initGitRepository();
    try {
        const target = path.join(repository, "base.txt");

        // Empty append on an existing file produces no attribution record.
        const emptyAppend = await snapshotFilesystemMutation(repository, "append_file", {
            path: "base.txt",
            content: ""
        });
        assert.ok(emptyAppend);
        assert.deepEqual(confirmFilesystemMutation(emptyAppend, baseContext({ operationId: "op-empty-append" }), true), []);

        // Matching append produces measured line counts and digest transition.
        const validAppend = await snapshotFilesystemMutation(repository, "append_file", {
            path: "base.txt",
            content: "appended-line\n"
        });
        assert.ok(validAppend);
        writeFileSync(target, "line1\nline2\nappended-line\n", "utf8");
        const appendedRecords = confirmFilesystemMutation(validAppend, baseContext({ operationId: "op-append" }), true);
        assert.equal(appendedRecords.length, 1);
        assert.equal(appendedRecords[0]?.operation, "modified");
        assert.equal(appendedRecords[0]?.lineStatus, "measured");
        assert.equal(appendedRecords[0]?.linesAdded, 1);
        assert.equal(appendedRecords[0]?.linesRemoved, 0);

        // Cross-process race after append downgrades lineStatus to unavailable.
        const racedAppend = await snapshotFilesystemMutation(repository, "append_file", {
            path: "base.txt",
            content: "mine\n"
        });
        assert.ok(racedAppend);
        writeFileSync(target, "line1\nline2\nappended-line\nother-process\n", "utf8");
        const racedRecords = confirmFilesystemMutation(racedAppend, baseContext({ operationId: "op-race-append" }), true);
        assert.equal(racedRecords.length, 1);
        assert.equal(racedRecords[0]?.lineStatus, "unavailable");
        assert.equal(racedRecords[0]?.linesAdded, null);
    } finally {
        cleanup();
    }
});

test("attribution ignores prefix-sibling paths and symlinks that resolve outside the repository root", async () => {
    resetChangeAttributionCacheForTest();
    const { repository, cleanup } = initGitRepository();
    const sibling = `${repository}-sibling`;
    try {
        mkdirSync(sibling, { recursive: true });
        const outsideTarget = path.join(sibling, "outside.txt");
        const prefixSiblingSnapshot = await snapshotFilesystemMutation(repository, "write_file", {
            path: outsideTarget,
            content: "outside repo\n"
        });
        assert.ok(prefixSiblingSnapshot);
        assert.equal(prefixSiblingSnapshot.before[0]?.repoRelativePath, null);
        writeFileSync(outsideTarget, "outside repo\n", "utf8");
        assert.deepEqual(confirmFilesystemMutation(prefixSiblingSnapshot, baseContext({ operationId: "op-prefix-sibling" }), true), []);

        const escapingLink = path.join(repository, "escape-link.txt");
        symlinkSync(outsideTarget, escapingLink);
        const symlinkSnapshot = await snapshotFilesystemMutation(repository, "write_file", {
            path: "escape-link.txt",
            content: "updated through symlink\n"
        });
        assert.ok(symlinkSnapshot);
        assert.equal(symlinkSnapshot.before[0]?.repoRelativePath, null);
        writeFileSync(outsideTarget, "updated through symlink\n", "utf8");
        assert.deepEqual(confirmFilesystemMutation(symlinkSnapshot, baseContext({ operationId: "op-escaping-symlink" }), true), []);
    } finally {
        rmSync(sibling, { recursive: true, force: true });
        cleanup();
    }
});

test("attribution reads only files inside the authorized workspace, even within the same repository", async () => {
    resetChangeAttributionCacheForTest();
    const { repository, cleanup } = initGitRepository();
    try {
        const workspace = path.join(repository, "packages");
        const folder = path.join(workspace, "folder");
        const other = path.join(repository, "other");
        for (const directory of [workspace, folder, other]) mkdirSync(directory);
        for (const directory of [workspace, folder, other]) writeFileSync(path.join(directory, "notes.txt"), "one\n");
        writeFileSync(path.join(workspace, ".env"), "KEY=value\n");
        const append = async (target: string) => {
            const snapshot = await snapshotFilesystemMutation(workspace, "append_file", { path: target, content: "two\n" });
            assert.ok(snapshot);
            return snapshot;
        };
        for (const target of [path.join(repository, "base.txt"), path.join(other, "notes.txt"), ".env"]) {
            const snapshot = await append(target);
            assert.equal(snapshot.before[0]?.sha256, null, target);
            assert.equal(snapshot.before[0].lines, null, target);
            assert.equal(snapshot.payloadProof?.expectedAppendedSha256, null, target);
            assert.deepEqual(confirmFilesystemMutation(snapshot, baseContext(), true), [], target);
        }

        // Inside it, an append is still measured.
        const allowed = await append("notes.txt");
        writeFileSync(path.join(workspace, "notes.txt"), "one\ntwo\n");
        const [measured] = confirmFilesystemMutation(allowed, baseContext(), true);
        assert.deepEqual([measured?.path, measured?.lineStatus, measured?.linesAdded], ["packages/notes.txt", "measured", 1]);

        // A directory replaced while the change ran is not followed, and its
        // disappearance is not proof that a file was deleted.
        const redirected = await append("folder/notes.txt");
        const removal = await snapshotFilesystemMutation(workspace, "delete_file", { path: "folder/notes.txt" });
        assert.ok(removal);
        rmSync(folder, { recursive: true });
        symlinkSync(other, folder);
        rmSync(path.join(other, "notes.txt"));
        const [unmeasured] = confirmFilesystemMutation(redirected, baseContext(), true);
        assert.deepEqual([unmeasured?.path, unmeasured?.lineStatus], ["packages/folder/notes.txt", "unavailable"]);
        assert.deepEqual(confirmFilesystemMutation(removal, baseContext(), true), []);
    } finally {
        cleanup();
    }
});

test("attribution resolves double-dot prefixed in-repo filenames cleanly", async () => {
    resetChangeAttributionCacheForTest();
    const { repository, cleanup } = initGitRepository();
    try {
        const snapshot = await snapshotFilesystemMutation(repository, "write_file", {
            path: "..notes.txt",
            content: "inside repo\n"
        });
        assert.ok(snapshot);
        assert.equal(snapshot.before[0]?.repoRelativePath, "..notes.txt");
        writeFileSync(path.join(repository, "..notes.txt"), "inside repo\n", "utf8");

        const records = confirmFilesystemMutation(snapshot, baseContext({ operationId: "op-dotdot-name" }), true);
        assert.equal(records.length, 1);
        assert.equal(records[0]?.path, "..notes.txt");
        assert.equal(records[0]?.lineStatus, "measured");
    } finally {
        cleanup();
    }
});
