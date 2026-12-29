import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { chatgptGoalConversationDigest } from "@simulatorlife/autodev-core";

import { buildAcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { findRuntimePackageBin, findRuntimePackageVersion } from "../src/shared/executables.ts";
import {
    lookupScopedCoordinatorTaskEvidence,
    openXacpxCoordinatorJournal,
    type XacpxCoordinatorCheckpoint
} from "../src/xacpx/coordinator-journal.ts";
import { FRESH_CODEX_TURN_ORIGIN, type NativeCodexOrigin, resolveNativeCodexOrigin } from "../src/xacpx/native-codex-origin.ts";
import type { XacpxTaskRecord } from "../src/xacpx/orchestration-contracts.ts";

const ADAPTER = "@agentclientprotocol/codex-acp";
const THREAD = "01a2c352-ea80-7fd0-9b12-bb0a91b6f52b";
const KEY = "autodev/native-codex-origin";

test("native metadata is exact actual-transport adapter evidence and not authority to select another native home", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-native-origin-"));
    const home = realpathSync(temporary.path);
    const nativeRoot = path.join(home, ".codex");
    const cwd = path.join(home, "workspace");
    const foreign = path.join(home, "foreign");
    for (const directory of [nativeRoot, cwd, foreign]) mkdirSync(directory, { mode: 0o700 });
    const entry = findRuntimePackageBin(ADAPTER, "codex-acp");
    const version = findRuntimePackageVersion(ADAPTER);
    assert.ok(entry && version);
    ensureLocalAdmission(nativeRoot);
    const launch = buildAcpProviderLaunchSpec({
        provider: "codex",
        role: "docs-researcher",
        model: "gpt-5.4",
        cwd,
        systemPrompt: "Synthetic fixture; do not launch.",
        sessionId: "origin-fixture",
        env: { HOME: home, CODEX_HOME: nativeRoot, PATH: process.env.PATH }
    });
    assert.equal(launch.program, process.execPath);
    assert.deepEqual(launch.programArgs, [entry]);
    const agentInfo = { name: ADAPTER, version };
    const rawOrigin = { version: 1, source: "codex-thread-start", nativeThreadId: THREAD, cwd, codexHome: nativeRoot, rolloutPath: null };
    const result = resolveNativeCodexOrigin(launch, agentInfo, THREAD, { [KEY]: rawOrigin }, true);
    if (process.platform === "win32") {
        assert.equal(result, null, "private physical source qualification is unavailable on Windows");
        return;
    }
    assert.deepEqual(result, {
        version: 1,
        provider: "codex",
        transport: "acp",
        adapterVersion: version,
        nativeThreadId: THREAD,
        cwd,
        nativeRoot,
        rolloutPath: null
    });
    assert.equal(Object.isFrozen(result), true);
    const serialized = JSON.stringify({ status: "completed", [FRESH_CODEX_TURN_ORIGIN]: result });
    assert.equal(serialized, '{"status":"completed"}');
    for (const origin of [
        { ...rawOrigin, nativeThreadId: "01a2c352-ea80-7fd0-9b12-bb0a91b6f52c" },
        { ...rawOrigin, cwd: foreign },
        { ...rawOrigin, codexHome: foreign },
        { ...rawOrigin, rolloutPath: path.join(foreign, "rollout-fixture-" + THREAD + ".jsonl") },
        { ...rawOrigin, version: 2 },
        { ...rawOrigin, extra: "private" }
    ])
        assert.equal(resolveNativeCodexOrigin(launch, agentInfo, THREAD, { [KEY]: origin }, true), null);
    assert.equal(resolveNativeCodexOrigin(launch, agentInfo, THREAD, { [KEY]: rawOrigin }, false), null);
    assert.equal(resolveNativeCodexOrigin(launch, { ...agentInfo, version: "0.0.0" }, THREAD, { [KEY]: rawOrigin }, true), null);
    assert.equal(resolveNativeCodexOrigin({ ...launch, routingProvider: "different" }, agentInfo, THREAD, { [KEY]: rawOrigin }, true), null);
    assert.equal(resolveNativeCodexOrigin(launch, agentInfo, THREAD, {}, true), null);
});

test("journal native origin sidecar is immutable, matches exact clean completed ephemeral task and leaves rollback checkpoint untouched", () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "ad-native-receipt-"));
    const workspace = realpathSync(temporary.path);
    const root = path.join(workspace, "journal");
    const nativeRoot = path.join(workspace, "native");
    mkdirSync(nativeRoot, { mode: 0o700 });
    const conversationDigest = chatgptGoalConversationDigest("a".repeat(24));
    const coordinatorSession = "coord-new";
    const task: XacpxTaskRecord = {
        taskId: "task-native",
        sourceHandle: coordinatorSession,
        sourceKind: "coordinator",
        coordinatorSession,
        workerSession: "child-explorer-1234abcd",
        workspace: "fixture",
        cwd: workspace,
        targetAgent: "explorer",
        role: "explorer",
        task: "PRIVATE PROMPT",
        summary: "PRIVATE SUMMARY",
        resultText: "PRIVATE OUTPUT",
        status: "completed",
        ephemeralWorkerSession: true,
        createdAt: "2026-12-27T03:00:01.000Z",
        updatedAt: "2026-12-27T03:00:02.000Z",
        eventSeq: 2,
        events: [
            { seq: 1, at: "2026-12-27T03:00:01.000Z", type: "created", status: "running" },
            { seq: 2, at: "2026-12-27T03:00:02.000Z", type: "status_changed", status: "completed" }
        ],
        provenance: {
            operationId: "12345678-1234-4123-8123-123456789abc",
            operationIndex: 0,
            admittedAt: "2026-12-27T03:00:00.500Z",
            conversation: conversationDigest,
            goal: null
        }
    };
    const scope = { coordinatorSession, workspace, conversationDigest, admittedAt: "2026-12-27T03:00:00.000Z" };
    const snapshot: XacpxCoordinatorCheckpoint = {
        version: 1,
        coordinatorSession,
        workspaceRoot: workspace,
        createdAt: scope.admittedAt,
        mayHaveExecuted: true,
        recoveryTickets: [],
        tasks: [task],
        groups: [],
        peers: [],
        messages: []
    };
    const nativeOrigin: NativeCodexOrigin = {
        version: 1,
        provider: "codex",
        transport: "acp",
        adapterVersion: "2.16.1",
        nativeThreadId: THREAD,
        cwd: workspace,
        nativeRoot,
        rolloutPath: null
    };
    const journalDirectory = path.join(root, createHash("sha256").update(coordinatorSession).digest("hex"));
    const checkpointFile = path.join(journalDirectory, "checkpoint.json");
    const receiptFile = path.join(journalDirectory, "task-diagnostic-" + createHash("sha256").update(task.taskId).digest("hex") + ".json");
    const journal = openXacpxCoordinatorJournal(root, coordinatorSession, workspace);
    try {
        journal.save(snapshot);
        const unchanged = readFileSync(checkpointFile, "utf8");
        journal.recordTaskNativeCodexOrigin({ ...task, workerSession: "child-other" }, nativeOrigin);
        assert.equal(lookupScopedCoordinatorTaskEvidence(root, scope, task.taskId, true).nativeOrigin, null);
        journal.recordTaskNativeCodexOrigin(task, nativeOrigin);
        assert.equal(readFileSync(checkpointFile, "utf8"), unchanged);
        assert.doesNotMatch(readFileSync(receiptFile, "utf8"), /PRIVATE PROMPT|PRIVATE SUMMARY|PRIVATE OUTPUT/u);
        assert.throws(() => journal.recordTaskNativeCodexOrigin(task, nativeOrigin), /EEXIST/u);
        assert.equal(lookupScopedCoordinatorTaskEvidence(root, scope, task.taskId, true).nativeOrigin, null, "dirty checkpoint never qualifies");
        journal.save({ ...snapshot, mayHaveExecuted: false });
        assert.deepEqual(lookupScopedCoordinatorTaskEvidence(root, scope, task.taskId, true).nativeOrigin, nativeOrigin);
        const unrelatedConversation = chatgptGoalConversationDigest("b".repeat(24));
        assert.equal(
            lookupScopedCoordinatorTaskEvidence(root, { ...scope, conversationDigest: unrelatedConversation }, task.taskId, true).nativeOrigin,
            null
        );
        assert.equal(lookupScopedCoordinatorTaskEvidence(root, scope, "task-unknown", true).nativeOrigin, null);
        const receipt = JSON.parse(readFileSync(receiptFile, "utf8"));
        writeFileSync(receiptFile, JSON.stringify({ ...receipt, terminalAt: "2026-12-27T03:00:03.000Z" }), { mode: 0o600 });
        assert.equal(lookupScopedCoordinatorTaskEvidence(root, scope, task.taskId, true).nativeOrigin, null);
        writeFileSync(receiptFile, "malformed", { mode: 0o600 });
        assert.equal(lookupScopedCoordinatorTaskEvidence(root, scope, task.taskId, true).nativeOrigin, null);
        assert.doesNotMatch(readFileSync(checkpointFile, "utf8"), /nativeRoot|nativeThreadId/u);
    } finally {
        journal.close();
    }
});
