import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { scanRecentSessions } from "../src/diagnostics/fleet-scan.ts";
import { readNativeSessionEvidence } from "../src/diagnostics/native-session-evidence.ts";
import { listRecentSessionsResponse, rolloutRoots } from "../src/diagnostics/rollout-discovery.ts";
import { buildSessionDiagnosticsReport } from "../src/diagnostics/session-report.ts";
import { OpenLITUsageClient } from "../src/usage/openlit-usage-client.ts";

test("native history joins existing diagnostics without pretending there are rollout metrics", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "native-session-history-"));
    const log = path.join(root.path, "router.log");
    const id = "native:claude_code:session-123";
    const event = (timestamp: string, outcome: string, thread = id) =>
        JSON.stringify({
            schema: "autodev-router-event-v1",
            phase: "native_session",
            origin: "native_session",
            timestamp,
            thread,
            outcome,
            clientSurface: "claude_code",
            model: "fixture-model",
            workspace: "project"
        });
    writeFileSync(log + ".1", event("2026-11-26T12:00:00.000Z", "start") + "\n");
    writeFileSync(
        log,
        [
            event("2026-11-26T12:01:00.000Z", "stop"),
            event("2026-11-26T12:02:00.000Z", "end"),
            event("2026-11-26T12:03:00.000Z", "start", "../secret")
        ].join("\n") + "\n"
    );
    const native = readNativeSessionEvidence(log);
    assert.deepEqual(native, [
        {
            id,
            clientSurface: "claude_code",
            firstObservedAt: "2026-11-26T12:00:00.000Z",
            startedAt: "2026-11-26T12:00:00.000Z",
            lastObservedAt: "2026-11-26T12:02:00.000Z",
            endedAt: "2026-11-26T12:02:00.000Z",
            lastEvent: "end",
            model: "fixture-model",
            workspace: "project",
            workspaceHistory: ["project"]
        }
    ]);
    const recent = listRecentSessionsResponse(rolloutRoots(root.path), 10, log);
    assert.equal(recent.sessions[0]?.id, id);
    const scan = scanRecentSessions({
        codexHome: root.path,
        routerLog: log,
        limit: 10
    });
    assert.equal(scan.recentSessions?.[0]?.id, id);
    assert.equal(scan.sessions.length, 0);
    assert.equal(scan.totals.sessions, 0);
    const report = await buildSessionDiagnosticsReport({
        id,
        codexHome: root.path,
        routerLog: log,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    });
    assert.equal(report.found, true);
    assert.equal(report.rootSessionId, id);
    assert.equal(report.nativeSession?.endedAt, "2026-11-26T12:02:00.000Z");
    assert.equal(report.threads.length, 0);
});

test("ChatGPT tool observations remain discoverable without fabricated start or end time", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "chatgpt-session-history-"));
    const log = path.join(root.path, "router.log");
    const id = "native:chatgpt:" + "a".repeat(24);
    const event = (timestamp: string, outcome: string) =>
        JSON.stringify({
            schema: "autodev-router-event-v1",
            phase: "native_session",
            origin: "native_session",
            timestamp,
            thread: id,
            outcome,
            clientSurface: "chatgpt",
            provider: "opencli-chatgpt",
            model: null,
            workspace: null
        });
    writeFileSync(log, [event("2026-11-30T12:00:00.000Z", "tool_start"), event("2026-11-30T12:01:00.000Z", "tool_stop")].join("\n") + "\n");
    assert.deepEqual(readNativeSessionEvidence(log), [
        {
            id,
            clientSurface: "chatgpt",
            firstObservedAt: "2026-11-30T12:00:00.000Z",
            startedAt: null,
            endedAt: null,
            lastObservedAt: "2026-11-30T12:01:00.000Z",
            lastEvent: "tool_stop",
            model: null,
            workspace: null
        }
    ]);
    assert.equal(listRecentSessionsResponse(rolloutRoots(root.path), 10, log).sessions[0]?.id, id);
});

test("ChatGPT native session joins verified external workspace bindings and delegated ACP child lineage", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "chatgpt-child-lineage-"));
    const runDirectory = path.join(root.path, "run");
    const gatewayDirectory = path.join(root.path, "mcp-gateway");
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(gatewayDirectory, { recursive: true, mode: 0o700 });
    const log = path.join(runDirectory, "router.log");
    const digest = "f38eaf7bc316e123be748e03";
    const nativeId = `native:chatgpt:${digest}`;
    const bindingSession = "jB-se0R9fFtLm_NvWrtnPcZx";

    writeFileSync(
        log,
        JSON.stringify({
            schema: "autodev-router-event-v1",
            phase: "native_session",
            origin: "native_session",
            timestamp: "2026-12-07T15:38:47.724Z",
            thread: nativeId,
            outcome: "tool_start",
            clientSurface: "chatgpt",
            provider: "opencli-chatgpt",
            model: null,
            workspace: "AutoDev"
        }) + "\n"
    );
    writeFileSync(
        path.join(gatewayDirectory, "external-workspaces.json"),
        JSON.stringify({
            version: 1,
            bindings: [
                {
                    bindingId: "5bec9a81-9a94-4a78-b747-e0598824c925",
                    conversationKey: digest,
                    role: "orchestrator",
                    workspace: "/workspace/AutoDev",
                    workspaceLabel: "AutoDev",
                    session: bindingSession,
                    admittedAt: "2026-12-07T15:36:14.048Z",
                    expiresAt: "2026-12-08T03:36:14.048Z",
                    admittedBy: "gateway:self-service"
                }
            ],
            pending: [],
            revoked: []
        }),
        { mode: 0o600 }
    );
    writeFileSync(
        path.join(runDirectory, "acp-pins.json"),
        JSON.stringify({
            schema: "autodev-acp-pins-v1",
            pid: 1234,
            updatedAt: "2026-12-07T15:38:47.724Z",
            pins: [
                {
                    sessionId: "child-worker-e5403b0b",
                    parentSessionId: `chatgpt:orchestrator:AutoDev:${bindingSession}`,
                    acpSessionId: "2975879b-f2d8-4704-b86c-b4b4bab0c6d6",
                    role: "worker",
                    provider: "antigravity-gemini",
                    model: "gemini-4-neon-medium",
                    reasoningEffort: null,
                    transport: "acp",
                    cwd: "/workspace/AutoDev",
                    createdAt: "2026-12-07T15:36:44.000Z",
                    updatedAt: "2026-12-07T15:38:00.000Z",
                    closedAt: null
                }
            ]
        }),
        { mode: 0o600 }
    );

    const recent = listRecentSessionsResponse(rolloutRoots(root.path), 10, log);
    assert.equal(recent.sessions[0]?.cwd, "AutoDev");

    const report = await buildSessionDiagnosticsReport({
        id: nativeId,
        codexHome: root.path,
        routerLog: log,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    });
    assert.equal(report.found, true);
    assert.equal(report.rootSessionId, nativeId);
    assert.equal(report.clientSurface, "chatgpt");
    assert.equal(report.nativeSession?.workspace, "AutoDev");
    assert.equal(report.acpPins?.length, 1);
    assert.equal(report.acpPins?.[0]?.sessionId, "child-worker-e5403b0b");

    // Reverse lookup by delegated child resolves back to the native ChatGPT parent.
    const childReport = await buildSessionDiagnosticsReport({
        id: "child-worker-e5403b0b",
        codexHome: root.path,
        routerLog: log,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    });
    assert.equal(childReport.found, true);
    assert.equal(childReport.rootSessionId, nativeId);
    assert.equal(childReport.clientSurface, "chatgpt");
});

test("ChatGPT diagnostics retain sessions beyond 1 MiB logs, preserve workspace switch history, and join XACPX tasks, peers, goals, browser turns, and ACP child router events", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "chatgpt-full-lineage-"));
    const runDirectory = path.join(root.path, "run");
    const gatewayDirectory = path.join(root.path, "mcp-gateway");
    const goalsDirectory = path.join(gatewayDirectory, "goals");
    const coordinatorADirectory = path.join(runDirectory, "xacpx-coordinators", "coord-a");
    const coordinatorBDirectory = path.join(runDirectory, "xacpx-coordinators", "coord-b");
    const coordinatorNestedDirectory = path.join(runDirectory, "xacpx-coordinators", "coord-nested");
    const coordinatorOtherDirectory = path.join(runDirectory, "xacpx-coordinators", "coord-other");
    for (const directory of [
        runDirectory,
        gatewayDirectory,
        goalsDirectory,
        coordinatorADirectory,
        coordinatorBDirectory,
        coordinatorNestedDirectory,
        coordinatorOtherDirectory
    ]) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
    }

    const digest = "11223344556677889900aabb";
    const otherDigest = "ffeeddccbbaa998877665544";
    const nativeId = `native:chatgpt:${digest}`;
    const convHash = createHash("sha256").update(digest, "utf8").digest("hex");
    const otherConvHash = createHash("sha256").update(otherDigest, "utf8").digest("hex");
    const goalId = "11111111-2222-4333-8444-555555555555";
    const sessionA = "sessionOldWorkspaceA123";
    const sessionB = "sessionNewWorkspaceB456";
    const log = path.join(runDirectory, "codex-model-router.launchd.err.log");

    // Put native_session event BEFORE > 1.2 MiB of noise to prove no 1 MiB tail truncation!
    const paddingLine = JSON.stringify({
        schema: "autodev-router-event-v1",
        phase: "other",
        timestamp: "2026-12-07T15:01:00.000Z",
        pad: "x".repeat(4000)
    });
    const paddingLines: string[] = [];
    for (let index = 0; index < 320; index += 1) {
        paddingLines.push(paddingLine);
    }
    writeFileSync(
        log,
        [
            JSON.stringify({
                schema: "autodev-router-event-v1",
                phase: "native_session",
                origin: "native_session",
                timestamp: "2026-12-07T15:00:00.000Z",
                thread: nativeId,
                outcome: "tool_start",
                clientSurface: "chatgpt",
                provider: "opencli-chatgpt",
                model: null,
                workspace: "ProjectA"
            }),
            ...paddingLines,
            JSON.stringify({
                schema: "autodev-router-event-v1",
                phase: "native_session",
                origin: "native_session",
                timestamp: "2026-12-07T15:20:00.000Z",
                thread: nativeId,
                outcome: "tool_stop",
                clientSurface: "chatgpt",
                provider: "opencli-chatgpt",
                model: null,
                workspace: "ProjectB"
            }),
            JSON.stringify({
                schema: "autodev-router-event-v1",
                timestamp: "2026-12-07T15:05:00.000Z",
                requestId: "req-child-a",
                thread: "child-worker-aaaa1111",
                phase: "selected",
                provider: "antigravity-gemini",
                model: "gemini-4-neon-medium"
            }),
            JSON.stringify({
                schema: "autodev-router-event-v1",
                timestamp: "2026-12-07T15:05:10.000Z",
                requestId: "req-child-a",
                thread: "child-worker-aaaa1111",
                phase: "result",
                provider: "antigravity-gemini",
                model: "gemini-4-neon-medium",
                outcome: "success",
                elapsedMs: 10_000,
                toolCalls: 3
            })
        ].join("\n") + "\n"
    );

    // Workspace switch: ProjectA archived in history, ProjectB active in bindings.
    writeFileSync(
        path.join(gatewayDirectory, "external-workspaces.json"),
        JSON.stringify({
            version: 1,
            bindings: [
                {
                    bindingId: "22222222-2222-4222-8222-222222222222",
                    conversationKey: digest,
                    role: "orchestrator",
                    workspace: "/workspace/ProjectB",
                    workspaceLabel: "ProjectB",
                    session: sessionB,
                    grant: "opaque-grant",
                    admittedAt: "2026-12-07T15:10:00.000Z",
                    expiresAt: "2026-12-08T15:10:00.000Z",
                    admittedBy: "gateway:self-service"
                }
            ],
            history: [
                {
                    bindingId: "11111111-1111-4111-8111-111111111111",
                    conversationKey: digest,
                    role: "orchestrator",
                    workspace: "/workspace/ProjectA",
                    workspaceLabel: "ProjectA",
                    session: sessionA,
                    admittedAt: "2026-12-07T15:00:00.000Z",
                    endedAt: "2026-12-07T15:10:00.000Z",
                    endReason: "rebound"
                }
            ],
            pending: [],
            revoked: []
        }),
        { mode: 0o600 }
    );

    // ACP pins for child in ProjectA (before switch) and nested grandchild!
    writeFileSync(
        path.join(runDirectory, "acp-pins.json"),
        JSON.stringify({
            schema: "autodev-acp-pins-v1",
            pid: 1234,
            updatedAt: "2026-12-07T15:05:12.000Z",
            pins: [
                {
                    sessionId: "child-worker-aaaa1111",
                    parentSessionId: `chatgpt:orchestrator:ProjectA:${sessionA}`,
                    acpSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                    role: "worker",
                    provider: "antigravity-gemini",
                    model: "gemini-4-neon-medium",
                    reasoningEffort: null,
                    transport: "acp",
                    cwd: "/workspace/ProjectA",
                    createdAt: "2026-12-07T15:04:55.000Z",
                    updatedAt: "2026-12-07T15:05:12.000Z",
                    closedAt: "2026-12-07T15:05:12.000Z"
                },
                {
                    sessionId: "child-explorer-bbbb2222",
                    parentSessionId: "local:worker:ProjectA:child-worker-aaaa1111",
                    acpSessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                    role: "explorer",
                    provider: "claude",
                    model: "claude-sonnet-5-5",
                    reasoningEffort: null,
                    transport: "acp",
                    cwd: "/workspace/ProjectA",
                    createdAt: "2026-12-07T15:05:02.000Z",
                    updatedAt: "2026-12-07T15:05:08.000Z",
                    closedAt: "2026-12-07T15:05:08.000Z"
                }
            ]
        }),
        { mode: 0o600 }
    );

    // XACPX coordinator checkpoints: ProjectA (old binding), ProjectB (new binding), nested child, and unrelated conversation!
    writeFileSync(
        path.join(coordinatorADirectory, "checkpoint.json"),
        JSON.stringify({
            version: 1,
            coordinatorSession: `chatgpt:orchestrator:ProjectA:${sessionA}`,
            workspaceRoot: "/workspace/ProjectA",
            createdAt: "2026-12-07T15:04:50.000Z",
            mayHaveExecuted: false,
            tasks: [
                {
                    taskId: "task-proj-a-1",
                    role: "worker",
                    status: "completed",
                    workspace: "/workspace/ProjectA",
                    workerSession: "child-worker-aaaa1111",
                    createdAt: "2026-12-07T15:04:55.000Z",
                    updatedAt: "2026-12-07T15:05:12.000Z",
                    provenance: { conversation: convHash, goal: { id: goalId, revision: 1 } }
                }
            ],
            groups: [],
            peers: [
                {
                    requestId: "peer-req-1",
                    originator: { alias: "orchestrator" },
                    target: { alias: "validator" },
                    status: "completed",
                    targetTransportSession: null,
                    createdAt: "2026-12-07T15:05:15.000Z",
                    updatedAt: "2026-12-07T15:05:25.000Z",
                    provenance: { conversation: convHash, goal: { id: goalId, revision: 1 } }
                }
            ]
        }),
        { mode: 0o600 }
    );
    writeFileSync(
        path.join(coordinatorBDirectory, "checkpoint.json"),
        JSON.stringify({
            version: 1,
            coordinatorSession: `chatgpt:orchestrator:ProjectB:${sessionB}`,
            workspaceRoot: "/workspace/ProjectB",
            createdAt: "2026-12-07T15:11:00.000Z",
            mayHaveExecuted: false,
            tasks: [
                {
                    taskId: "task-proj-b-2",
                    role: "validator",
                    status: "failed",
                    allocationLimited: true,
                    workspace: "/workspace/ProjectB",
                    workerSession: null,
                    createdAt: "2026-12-07T15:11:05.000Z",
                    updatedAt: "2026-12-07T15:11:10.000Z",
                    provenance: { conversation: convHash, goal: null }
                }
            ],
            groups: [],
            peers: []
        }),
        { mode: 0o600 }
    );
    writeFileSync(
        path.join(coordinatorNestedDirectory, "checkpoint.json"),
        JSON.stringify({
            version: 1,
            coordinatorSession: "local:worker:ProjectA:child-worker-aaaa1111",
            workspaceRoot: "/workspace/ProjectA",
            createdAt: "2026-12-07T15:05:01.000Z",
            mayHaveExecuted: false,
            tasks: [
                {
                    taskId: "task-nested-3",
                    role: "explorer",
                    status: "completed",
                    workspace: "/workspace/ProjectA",
                    workerSession: "child-explorer-bbbb2222",
                    createdAt: "2026-12-07T15:05:02.000Z",
                    updatedAt: "2026-12-07T15:05:08.000Z"
                }
            ],
            groups: [],
            peers: []
        }),
        { mode: 0o600 }
    );
    // Unrelated conversation sharing ProjectB MUST NOT leak!
    writeFileSync(
        path.join(coordinatorOtherDirectory, "checkpoint.json"),
        JSON.stringify({
            version: 1,
            coordinatorSession: "chatgpt:orchestrator:ProjectB:otherSession9999",
            workspaceRoot: "/workspace/ProjectB",
            createdAt: "2026-12-07T15:12:00.000Z",
            mayHaveExecuted: false,
            tasks: [
                {
                    taskId: "task-other-conv",
                    role: "worker",
                    status: "completed",
                    workspace: "/workspace/ProjectB",
                    createdAt: "2026-12-07T15:12:01.000Z",
                    updatedAt: "2026-12-07T15:12:05.000Z",
                    provenance: { conversation: otherConvHash, goal: null }
                }
            ],
            groups: [],
            peers: []
        }),
        { mode: 0o600 }
    );

    // Linked goal and browser-observed native turn!
    writeFileSync(
        path.join(goalsDirectory, `${"a".repeat(64)}.json`),
        JSON.stringify({
            conversationDigest: convHash,
            workspaceLabel: "ProjectA",
            goal: {
                id: goalId,
                status: "completed",
                title: "Ship diagnostics",
                progressPercent: 100,
                observedUsage: { continuationsDispatched: 2 },
                stopReason: null,
                createdAt: "2026-12-07T15:01:00.000Z",
                updatedAt: "2026-12-07T15:09:00.000Z"
            }
        }),
        { mode: 0o600 }
    );
    writeFileSync(
        path.join(goalsDirectory, "browser-turn-history.json"),
        JSON.stringify({
            version: 1,
            turns: [
                {
                    turnKey: "inst-1:1:prompt-1",
                    conversationKey: digest,
                    browserConversationId: "6b16ca76-a258-43ea-8f02-000000000001",
                    journalInstanceId: "aaaaaaaa-1111-4111-8111-111111111111",
                    startedAt: "2026-12-07T15:01:00.000Z",
                    endedAt: "2026-12-07T15:01:15.000Z",
                    durationMs: 15_000,
                    interTurnMs: null,
                    outcome: "completed",
                    goalId,
                    continuationDispatchId: null,
                    observedAt: "2026-12-07T15:01:21.000Z"
                }
            ]
        }),
        { mode: 0o600 }
    );

    const report = await buildSessionDiagnosticsReport({
        id: nativeId,
        codexHome: root.path,
        routerLog: log,
        offline: true,
        includeEfficiency: false,
        includeEvents: true,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    });

    assert.equal(report.found, true);
    assert.equal(report.rootSessionId, nativeId);
    assert.equal(report.clientSurface, "chatgpt");
    assert.equal(report.nativeSession?.firstObservedAt, "2026-12-07T15:00:00.000Z");
    assert.equal(report.nativeSession?.startedAt, null);
    assert.deepEqual(report.nativeSession?.workspaceHistory, ["ProjectA", "ProjectB"]);
    assert.equal(report.nativeSession?.observedTurns?.length, 1);
    assert.equal(report.nativeSession?.observedTurns?.[0]?.durationMs, 15_000);

    // Delegated tasks include old workspace, new workspace, and nested grandchild — NEVER the unrelated conversation!
    assert.deepEqual(
        report.delegatedTasks?.map((t) => t.taskId),
        ["task-proj-a-1", "task-nested-3", "task-proj-b-2"]
    );
    assert.equal(report.delegatedTasks?.[2]?.allocationLimited, true);
    // A task that recorded provenance without a goal ran under no goal; one with
    // no provenance at all leaves its goal unobserved.
    assert.equal(report.delegatedTasks?.[2]?.goalId, null);
    assert.equal(report.delegatedTasks?.[2]?.provenanceRecorded, true);
    assert.equal(report.delegatedTasks?.[1]?.provenanceRecorded, undefined);
    assert.equal(report.peerRequests?.length, 1);
    assert.equal(report.peerRequests?.[0]?.requestId, "peer-req-1");
    assert.equal(report.linkedGoals?.length, 1);
    assert.equal(report.linkedGoals?.[0]?.goalId, goalId);

    // ACP pins include BOTH direct child and nested grandchild!
    assert.equal(report.acpPins?.length, 2);

    // ACP child router events are populated WITHOUT any Codex rollout file!
    assert.equal(report.aggregates.routerRequests, 1);
    assert.equal(report.aggregates.byProvider["antigravity-gemini"]?.requests, 1);
    assert.equal(report.eventsPage.total, 2);
});

test("a host's own session id reaches the session its namespaced identity names", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "native-host-session-alias-"));
    const log = path.join(root.path, "router.log");
    const hostSessionId = "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511";
    const id = `native:minimax_code:${hostSessionId}`;
    const event = (timestamp: string, outcome: string) =>
        JSON.stringify({
            schema: "autodev-router-event-v1",
            phase: "native_session",
            origin: "native_session",
            timestamp,
            thread: id,
            outcome,
            clientSurface: "minimax_code",
            model: "MiniMax-M3.1-Flash",
            workspace: "AutoDev"
        });
    writeFileSync(log, [event("2026-12-09T03:02:34.390Z", "start"), event("2026-12-09T03:51:36.058Z", "end")].join("\n") + "\n");

    const report = await buildSessionDiagnosticsReport({
        id: hostSessionId,
        codexHome: root.path,
        routerLog: log,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    });

    assert.equal(report.found, true);
    assert.equal(report.rootSessionId, id);
    assert.equal(report.clientSurface, "minimax_code");
    assert.equal(report.nativeSession?.lastObservedAt, "2026-12-09T03:51:36.058Z");
    assert.equal(report.nativeSession?.model, "MiniMax-M3.1-Flash");
    assert.equal(report.nativeSession?.workspace, "AutoDev");
    assert.equal(report.threads.length, 0);
});

test("an Antigravity IDE conversation UUID resolves to its observed native session", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "antigravity-native-session-alias-"));
    const log = path.join(root.path, "router.log");
    const hostSessionId = "8f699f76-2237-4d71-9b0c-54d3b617efa5";
    const id = `native:antigravity_ide:${hostSessionId}`;
    const event = (timestamp: string, outcome: string) =>
        JSON.stringify({
            schema: "autodev-router-event-v1",
            phase: "native_session",
            origin: "native_session",
            timestamp,
            thread: id,
            outcome,
            clientSurface: "antigravity_ide",
            model: "gemini-fixture",
            workspace: "AutoDev"
        });
    writeFileSync(
        log,
        [event("2026-12-14T14:00:00.000Z", "start"), event("2026-12-14T14:05:00.000Z", "stop")].join("\n") + "\n"
    );

    const report = await buildSessionDiagnosticsReport({
        id: hostSessionId,
        codexHome: root.path,
        routerLog: log,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    });

    assert.equal(report.found, true);
    assert.equal(report.rootSessionId, id);
    assert.equal(report.clientSurface, "antigravity_ide");
    assert.equal(report.nativeSession?.lastEvent, "stop");
    assert.equal(report.nativeSession?.model, "gemini-fixture");
    assert.equal(report.nativeSession?.workspace, "AutoDev");
    assert.equal(report.threads.length, 0);
});

test("a host id two clients claim resolves to neither of them", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "native-host-session-ambiguous-"));
    const log = path.join(root.path, "router.log");
    const hostSessionId = "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511";
    const event = (timestamp: string, client: string) =>
        JSON.stringify({
            schema: "autodev-router-event-v1",
            phase: "native_session",
            origin: "native_session",
            timestamp,
            thread: `native:${client}:${hostSessionId}`,
            outcome: "start",
            clientSurface: client,
            model: "fixture-model",
            workspace: "project"
        });
    writeFileSync(log, [event("2026-12-09T03:02:34.390Z", "minimax_code"), event("2026-12-09T03:03:34.390Z", "claude_code")].join("\n") + "\n");

    const report = await buildSessionDiagnosticsReport({
        id: hostSessionId,
        codexHome: root.path,
        routerLog: log,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        includeItems: false,
        eventsLimit: 50,
        eventsOffset: 0,
        itemsLimit: 50,
        itemsOffset: 0
    });

    // Two clients own two different sessions under the same host id, and
    // neither of them may be guessed.
    assert.equal(report.found, false);
    assert.equal(report.nativeSession, undefined);
});

test("OpenLITUsageClient does not fabricate $0 cost when total is 0 or no span carries costUsd", async () => {
    const emptyClient = new OpenLITUsageClient({
        baseUrl: "http://127.0.0.1:3000",
        serviceToken: "secret",
        fetchImpl: async () =>
            Response.json({
                schema: "autodev-openlit-session-usage-v5",
                toolCalls: { status: "observed", partial: false, rows: [] },
                skillReads: { status: "observed", partial: false, rows: [] },
                status: "observed",
                partial: false,
                total: 0,
                limit: 50,
                offset: 0,
                hasMore: false,
                estimatedCostUsd: 0,
                spans: []
            })
    });
    const emptyResult = await emptyClient.querySession("child-worker-empty", { range: "24H" });
    assert.equal(emptyResult.kind, "ok");
    if (emptyResult.kind === "ok") assert.equal(emptyResult.data.estimatedCostUsd, null);

    const nullCostClient = new OpenLITUsageClient({
        baseUrl: "http://127.0.0.1:3000",
        serviceToken: "secret",
        fetchImpl: async () =>
            Response.json({
                schema: "autodev-openlit-session-usage-v5",
                toolCalls: { status: "observed", partial: false, rows: [] },
                skillReads: { status: "observed", partial: false, rows: [] },
                status: "observed",
                partial: false,
                total: 1,
                limit: 50,
                offset: 0,
                hasMore: false,
                estimatedCostUsd: 0,
                spans: [
                    {
                        spanId: "0123456789abcdef",
                        traceId: "0123456789abcdef0123456789abcdef",
                        parentSpanId: null,
                        operationName: "chat",
                        timestamp: "2026-12-07T15:00:00.000Z",
                        durationNs: 1_000_000,
                        statusCode: "OK",
                        provider: "antigravity-gemini",
                        conversationId: null,
                        requestedModel: "gemini-4-neon-medium",
                        role: "worker",
                        workspace: "AutoDev",
                        inputTokens: 1000,
                        outputTokens: 200,
                        cacheReadInputTokens: null,
                        costUsd: null,

                        compactionProvider: null,
                        hopRoute: null,
                        hopFrom: null,
                        hopTo: null,
                        hopReason: null
                    }
                ]
            })
    });
    const nullCostResult = await nullCostClient.querySession("child-worker-nullcost", { range: "24H" });
    assert.equal(nullCostResult.kind, "ok");
    if (nullCostResult.kind === "ok") assert.equal(nullCostResult.data.estimatedCostUsd, null);
});
