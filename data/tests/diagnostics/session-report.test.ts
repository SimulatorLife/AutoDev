import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { ACP_PIN_LEDGER_SCHEMA, isSessionDiagnosticsReport } from "@simulatorlife/autodev-core";

import { hasOpenTurn } from "../../src/diagnostics/live-context.ts";
import { buildSessionDiagnosticsReport, type TaskReportScope } from "../../src/diagnostics/session-report.ts";
import { CHILD, fixture, rolloutLine, ROOT, routerEvent } from "./fixture.ts";

async function report(
    home: string,
    routerLog: string,
    overrides: Partial<{
        id: string;
        offline: boolean;
        includeEfficiency: boolean;
        includeEvents: boolean;
        eventsLimit: number;
        eventsOffset: number;
        includeItems: boolean;
        itemsLimit: number;
        itemsOffset: number;
        threadId: string;
        taskScope: TaskReportScope;
    }> = {}
) {
    return buildSessionDiagnosticsReport({
        id: ROOT,
        codexHome: home,
        routerLog,
        offline: true,
        includeEfficiency: false,
        includeEvents: false,
        eventsLimit: 50,
        eventsOffset: 0,
        includeItems: false,
        itemsLimit: 50,
        itemsOffset: 0,
        ...overrides
    });
}

test("a session's report names the session, its threads and its router state", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const result = await report(home, routerLog);
        assert.equal(result.schema, "autodev-session-diagnostics-v3");
        assert.equal(result.found, true);
        assert.equal(result.rootSessionId, ROOT);
        assert.equal(result.threads.length, 2);
        assert.equal(result.router.length, 2);
        assert.equal(isSessionDiagnosticsReport(result), true);
    } finally {
        cleanup();
    }
});

test("an id that names a child thread reports the session it belongs to, not how it matched", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const result = await report(home, routerLog, { id: CHILD });
        assert.equal(result.found, true);
        assert.equal(result.rootSessionId, ROOT);
        // The report names the session it is about. How the id was resolved is
        // a receipt of the lookup, and the contract carries no such field.
        assert.equal(Object.hasOwn(result, "matchedByThreadId"), false);
    } finally {
        cleanup();
    }
});

test("an id that matches no rollout is not found, and says so", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const result = await report(home, routerLog, {
            id: "01a0b6ff-0000-7000-8000-000000000009"
        });
        assert.equal(result.found, false);
        assert.equal(result.threads.length, 0);
        assert.equal(result.aggregates.threadCount, 0);
    } finally {
        cleanup();
    }
});

test("the router events are a bounded page with an exact total", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const all = await report(home, routerLog, {
            includeEvents: true,
            eventsLimit: 1
        });
        assert.equal(all.eventsPage.limit, 1);
        assert.equal(all.eventsPage.items.length, 1);
        assert.ok(all.eventsPage.total >= 2);
        assert.equal(all.eventsPage.hasMore, all.eventsPage.total > 1);

        const second = await report(home, routerLog, {
            includeEvents: true,
            eventsLimit: 1,
            eventsOffset: 1
        });
        assert.equal(second.eventsPage.offset, 1);
        assert.notDeepEqual(
            second.eventsPage.items.map((item) => item.at),
            all.eventsPage.items.map((item) => item.at)
        );
    } finally {
        cleanup();
    }
});

test("the events are empty when they were not asked for", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const result = await report(home, routerLog);
        assert.deepEqual(result.eventsPage.items, []);
        assert.equal(result.eventsPage.total, 0);
        assert.equal(result.eventsPage.hasMore, false);
    } finally {
        cleanup();
    }
});

test("the rollout items are a bounded page that names the thread they came from", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const result = await report(home, routerLog, {
            includeItems: true,
            itemsLimit: 2
        });
        assert.ok(result.itemsPage.total > 0);
        assert.equal(result.itemsPage.items.length, 2);
        assert.ok(result.itemsPage.items.every((item) => item.threadId.length > 0));
        assert.ok(result.threads.every((thread) => thread.items === undefined));
    } finally {
        cleanup();
    }
});

test("the items of one thread are the items of that thread", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const result = await report(home, routerLog, {
            includeItems: true,
            itemsLimit: 100,
            threadId: CHILD
        });
        assert.ok(result.itemsPage.total > 0);
        assert.ok(result.itemsPage.items.every((item) => item.threadId === CHILD));
    } finally {
        cleanup();
    }
});

test("the aggregates roll the threads up into the session's numbers", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const result = await report(home, routerLog);
        const aggregates = result.aggregates;
        assert.equal(aggregates.threadCount, 2);
        assert.equal(aggregates.turnsTotal, 2);
        assert.equal(aggregates.toolFailuresTotal, 1);
        assert.equal(aggregates.toolFailuresByCategory["transport-closed"], 1);
        assert.equal(aggregates.routerRequests, 2);
        assert.equal(aggregates.routerFailures, 1);
    } finally {
        cleanup();
    }
});

test("the efficiency summary is present only when it was asked for", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const without = await report(home, routerLog);
        assert.equal(without.efficiency, null);
        const withEfficiency = await report(home, routerLog, {
            includeEfficiency: true
        });
        assert.ok(withEfficiency.efficiency);
        assert.ok(Array.isArray(withEfficiency.efficiency.disabledProviders));
    } finally {
        cleanup();
    }
});

test("an offline report does not read live state", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const result = await report(home, routerLog, { offline: true });
        assert.equal(result.live, null);
    } finally {
        cleanup();
    }
});

test("the session aggregates sum each thread's skill reads and keep its prompt maxima", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const directory = path.join(home, "sessions", "2026", "09", "18");
        const rollout = (id: string, lines: string[]): void => {
            writeFileSync(
                path.join(directory, `rollout-2026-09-18T17-00-00-${id}.jsonl`),
                [
                    rolloutLine("2026-09-18T21:20:00.000Z", "session_meta", {
                        id,
                        session_id: ROOT,
                        ...(id === CHILD && { parent_thread_id: ROOT }),
                        cwd: "/tmp/repo"
                    }),
                    ...lines
                ].join("\n")
            );
        };
        const developer = (text: string): string =>
            rolloutLine("2026-09-18T21:20:01.000Z", "response_item", {
                type: "message",
                role: "developer",
                content: [{ type: "input_text", text }]
            });
        const read = (callId: string, input: string): string =>
            rolloutLine("2026-09-18T21:20:02.000Z", "response_item", {
                type: "custom_tool_call",
                name: "exec",
                call_id: callId,
                input
            });
        rollout(ROOT, [developer("root prompt 😀"), read("r1", "cat /x/skills/kiss/SKILL.md")]);
        rollout(CHILD, [
            developer("child"),
            read("c1", "cat /x/skills/kiss/SKILL.md"),
            read("c2", "cat /x/skills/kiss/SKILL.md /x/skills/dry/SKILL.md")
        ]);

        const result = await report(home, routerLog, { includeEfficiency: true });
        assert.equal(isSessionDiagnosticsReport(result), true);
        const byId = new Map(result.threads.map((thread) => [thread.id, thread]));
        assert.deepEqual(byId.get(ROOT)?.efficiency?.prompt.skillReadCounts, {
            kiss: 1
        });
        assert.deepEqual(byId.get(CHILD)?.efficiency?.prompt.skillReadCounts, {
            dry: 1,
            kiss: 2
        });
        assert.deepEqual(result.aggregates.skillReadCounts, { dry: 1, kiss: 3 });
        assert.equal(result.aggregates.uniqueSkillsRead, 2);
        assert.equal(result.aggregates.maxInitialDeveloperChars, 13);
        assert.equal(result.aggregates.maxInitialDeveloperBytes, 16);
        assert.equal(result.aggregates.maxInitialDeveloperTokens, null);
    } finally {
        cleanup();
    }
});

test("session report exposes the root thread clientSurface without fabricating child surfaces", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const result = await report(home, routerLog);
        assert.equal(isSessionDiagnosticsReport(result), true);
        assert.equal(result.clientSurface, "codex_desktop");
        const byId = new Map(result.threads.map((thread) => [thread.id, thread]));
        assert.equal(byId.get(ROOT)?.clientSurface, "codex_desktop");
        assert.equal(byId.get(CHILD)?.clientSurface, null);
        const missing = await buildSessionDiagnosticsReport({
            id: "01a0b699-0000-7000-8000-000000000999",
            codexHome: home,
            routerLog,
            includeEfficiency: false,
            includeEvents: false,
            includeItems: false,
            eventsLimit: 10,
            eventsOffset: 0,
            itemsLimit: 10,
            itemsOffset: 0,
            offline: true
        });
        assert.equal(missing.found, false);
        assert.equal(missing.clientSurface, null);
    } finally {
        cleanup();
    }
});

test("ACP pin ledger attributes threads without router events, discovers child ACP rollouts via coordinator link, and refuses symlinks", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        // Remove router log events by pointing to a non-existent router log so
        // attribution comes strictly from the ACP pin ledger.
        const emptyRouterLog = path.join(home, "run", "missing-router.err.log");
        const runDirectory = path.join(home, "run");
        mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
        chmodSync(runDirectory, 0o700);

        const acpChildThreadId = "01a0b677-0000-7000-8000-000000000099";
        const childDay = path.join(home, "sessions", "2026", "11", "27");
        mkdirSync(childDay, { recursive: true });
        writeFileSync(
            path.join(childDay, `rollout-2026-11-27T10-00-00-${acpChildThreadId}.jsonl`),
            `${rolloutLine("2026-11-27T10:00:00.000Z", "session_meta", {
                id: acpChildThreadId,
                session_id: acpChildThreadId,
                parent_thread_id: null,
                role: "worker",
                model: "autodev/worker",
                cwd: "/repo"
            })}\n`
        );

        const pinsPath = path.join(runDirectory, "acp-pins.json");
        writeFileSync(
            pinsPath,
            JSON.stringify({
                schema: ACP_PIN_LEDGER_SCHEMA,
                pid: process.pid,
                updatedAt: "2026-11-27T10:00:05.000Z",
                pins: [
                    {
                        sessionId: "child-worker-abc",
                        parentSessionId: `local:orchestrator:repo:${ROOT}`,
                        acpSessionId: acpChildThreadId,
                        role: "worker",
                        provider: "claude",
                        model: "claude-sonnet-4-5",
                        reasoningEffort: "high",
                        transport: "acp",
                        cwd: "/repo",
                        createdAt: "2026-11-27T10:00:00.000Z",
                        updatedAt: "2026-11-27T10:00:05.000Z",
                        closedAt: null
                    }
                ]
            }),
            { mode: 0o600 }
        );
        chmodSync(pinsPath, 0o600);

        const rootReport = await report(home, emptyRouterLog, { id: ROOT });
        assert.equal(isSessionDiagnosticsReport(rootReport), true);
        assert.equal(rootReport.acpPins?.length, 1);
        const acpChildRouter = rootReport.router.find((entry) => entry.thread === acpChildThreadId);
        assert.ok(acpChildRouter);
        assert.equal(acpChildRouter.matchedBy, "acp-pin");
        assert.deepEqual(acpChildRouter.providerSequence, ["claude"]);
        assert.deepEqual(acpChildRouter.modelSequence, ["claude-sonnet-4-5"]);

        // Unpinned root thread with no router events keeps providerSequence empty.
        const rootRouter = rootReport.router.find((entry) => entry.thread === ROOT);
        assert.ok(rootRouter);
        assert.deepEqual(rootRouter.providerSequence, []);

        // Lookup by child ACP pin id also resolves the session cleanly.
        const pinLookup = await report(home, emptyRouterLog, {
            id: "child-worker-abc"
        });
        assert.equal(pinLookup.found, true);
        assert.equal(pinLookup.rootSessionId, ROOT);
        assert.ok(pinLookup.threads.some((thread) => thread.id === acpChildThreadId));

        // Pre-ACP router events stay intact even if an unlinked router log is used.
        const withRouterLogs = await report(home, routerLog, { id: ROOT });
        assert.equal(withRouterLogs.router.find((entry) => entry.thread === ROOT)?.matchedBy, "thread");

        // Symlinked pin ledger must be ignored cleanly.
        const realPins = path.join(home, "outside.json");
        writeFileSync(realPins, "{}");
        const symlinkPins = path.join(runDirectory, "acp-pins.json");
        writeFileSync(symlinkPins, "{}");
        const { unlink } = await import("node:fs/promises");
        await unlink(symlinkPins);
        symlinkSync(realPins, symlinkPins);
        const symlinkedReport = await report(home, emptyRouterLog, { id: ROOT });
        assert.equal(symlinkedReport.acpPins, undefined);
    } finally {
        cleanup();
    }
});

test("hasOpenTurn scans backwards across chunk boundaries without whole-file string reads", () => {
    const { home, cleanup } = fixture();
    try {
        const emptyFile = path.join(home, "empty.jsonl");
        writeFileSync(emptyFile, "");
        assert.equal(hasOpenTurn(emptyFile), false);

        const filler = "x".repeat(300 * 1024);

        const noMarkersFile = path.join(home, "no-markers.jsonl");
        writeFileSync(noMarkersFile, filler);
        assert.equal(hasOpenTurn(noMarkersFile), false);

        const openFarBackFile = path.join(home, "open-far-back.jsonl");
        writeFileSync(openFarBackFile, '{"type":"task_started"}\n' + filler);
        assert.equal(hasOpenTurn(openFarBackFile), true);

        const closedFarBackFile = path.join(home, "closed-far-back.jsonl");
        writeFileSync(closedFarBackFile, '{"type":"task_started"}\n{"type":"task_complete"}\n' + filler);
        assert.equal(hasOpenTurn(closedFarBackFile), false);

        const abortedFarBackFile = path.join(home, "aborted-far-back.jsonl");
        writeFileSync(abortedFarBackFile, '{"type":"task_started"}\n{"type":"turn_aborted"}\n' + filler);
        assert.equal(hasOpenTurn(abortedFarBackFile), false);

        // Place the marker so it straddles the 256 KiB boundary from EOF.
        const marker = '"type":"task_started"';
        const boundaryTail = "y".repeat(256 * 1024 - 10);
        const boundaryFile = path.join(home, "boundary.jsonl");
        writeFileSync(boundaryFile, "z".repeat(4096) + marker + boundaryTail);
        assert.equal(hasOpenTurn(boundaryFile), true);
    } finally {
        cleanup();
    }
});

/**
One Codex session whose own metadata names the client and the build it ran.
*/
function codexSession(home: string, id: string, cliVersion?: string): void {
    const day = path.join(home, "sessions", "2026", "09", "18");
    mkdirSync(day, { recursive: true });
    writeFileSync(
        path.join(day, `rollout-2026-09-18T17-00-00-${id}.jsonl`),
        [
            rolloutLine("2026-09-18T21:18:00.000Z", "session_meta", {
                id,
                session_id: id,
                thread_source: "user",
                model_provider: "local_model_router",
                ...(cliVersion && { cli_version: cliVersion }),
                originator: "codex_cli_rs",
                cwd: "/tmp/repo",
                timestamp: "2026-09-18T21:18:00.000Z"
            }),
            rolloutLine("2026-09-18T21:18:05.000Z", "event_msg", {
                type: "task_started",
                turn_id: "t-root"
            }),
            rolloutLine("2026-09-18T21:32:00.000Z", "event_msg", {
                type: "task_complete",
                turn_id: "t-root"
            })
        ].join("\n") + "\n"
    );
}

/**
One coordinator journal, as the Runtime writes it: the delegating session's
own journal, naming the worker session its task ran in.
*/
function coordinatorJournal(home: string, coordinatorSession: string, workerSession: string): void {
    const name = createHash("sha256").update(coordinatorSession).digest("hex");
    mkdirSync(path.join(home, "run", "xacpx-coordinators"), { recursive: true, mode: 0o700 });
    const directory = path.join(home, "run", "xacpx-coordinators", name);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
        path.join(directory, "checkpoint.json"),
        JSON.stringify({
            version: 1,
            coordinatorSession,
            workspaceRoot: "/tmp/repo",
            createdAt: "2026-09-18T21:19:00.000Z",
            mayHaveExecuted: false,
            tasks: [
                {
                    taskId: "task-parented",
                    coordinatorSession,
                    workerSession,
                    workspace: "/tmp/repo",
                    cwd: "/tmp/repo",
                    role: "worker",
                    status: "completed",
                    createdAt: "2026-09-18T21:19:00.000Z",
                    updatedAt: "2026-09-18T21:32:00.000Z",
                    eventSeq: 1,
                    events: []
                }
            ],
            groups: [],
            peers: []
        }),
        { mode: 0o600 }
    );
}

/**
The canonical pin ledger, as the Runtime writes it.
*/
function pinLedger(home: string, pins: readonly Record<string, unknown>[]): void {
    const runDirectory = path.join(home, "run");
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    chmodSync(runDirectory, 0o700);
    const pinsPath = path.join(runDirectory, "acp-pins.json");
    writeFileSync(
        pinsPath,
        JSON.stringify({
            schema: ACP_PIN_LEDGER_SCHEMA,
            pid: process.pid,
            updatedAt: "2026-09-18T21:19:00.000Z",
            pins: pins.map((pin) => ({
                acpSessionId: null,
                role: "worker",
                provider: "claude",
                model: "claude-sonnet-4-5",
                reasoningEffort: null,
                transport: "acp",
                cwd: "/tmp/repo",
                createdAt: "2026-09-18T21:18:00.000Z",
                updatedAt: "2026-09-18T21:19:00.000Z",
                closedAt: null,
                ...pin
            }))
        }),
        { mode: 0o600 }
    );
    chmodSync(pinsPath, 0o600);
}

test("a Codex app's report carries the app's own reported version apart from the Codex build it runs", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const request = (at: string, fields: Record<string, unknown>): void =>
            appendFileSync(routerLog, `${routerEvent(at, { requestId: `req-${at}`, phase: "selected", role: null, ...fields })}\n`);
        // The Codex app names itself in the request it opens the session with,
        // and the app-server presents that app's own build beside its
        // identifier, so the request is the app's own version evidence.
        request("2026-09-18T21:18:10.000Z", { thread: ROOT, clientSurface: "codex_desktop", clientVersion: "0.170.0" });
        request("2026-09-18T21:19:10.000Z", { thread: ROOT, clientSurface: "codex_desktop", clientVersion: "0.171.0-alpha.13" });

        const result = await report(home, routerLog);
        assert.equal(result.clientSurface, "codex_desktop");
        assert.deepEqual(result.clientVersion, { version: "0.171.0-alpha.13", source: "http_user_agent" });
        // The rollout's build stays the engine's own fact.
        assert.equal(result.threads.find((thread) => thread.parentId === null)?.cliVersion, "0.169.0");
        assert.equal(isSessionDiagnosticsReport(result), true);
    } finally {
        cleanup();
    }
});

test("a Codex CLI's report carries the version the client recorded about itself", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const id = "01a0b6c1-0000-7000-8000-000000000011";
        codexSession(home, id, "0.171.0");
        const result = await buildSessionDiagnosticsReport({
            id,
            codexHome: home,
            routerLog,
            offline: true,
            includeEfficiency: false,
            includeEvents: false,
            eventsLimit: 50,
            eventsOffset: 0,
            includeItems: false,
            itemsLimit: 50,
            itemsOffset: 0
        });
        assert.equal(result.clientSurface, "codex_cli");
        assert.deepEqual(result.clientVersion, { version: "0.171.0", source: "codex_session_meta" });
        assert.equal(isSessionDiagnosticsReport(result), true);
    } finally {
        cleanup();
    }
});

test("a managed session's report carries the version the peer host reported in its own request", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const id = "01a0b6c2-0000-7000-8000-000000000012";
        // The session's own metadata names the client but records no build of
        // it: the peer host reported its build in the request it opened with.
        codexSession(home, id);
        const request = (at: string, fields: Record<string, unknown>): void =>
            appendFileSync(routerLog, `${routerEvent(at, { requestId: `req-${at}`, phase: "selected", role: null, ...fields })}\n`);
        assert.equal((await report(home, routerLog, { id })).clientVersion, undefined);

        request("2026-09-18T21:18:10.000Z", { thread: id, clientSurface: "codex_cli", clientVersion: "0.170.0" });
        request("2026-09-18T21:19:10.000Z", { thread: id, clientSurface: "codex_cli", clientVersion: "0.171.0-alpha.13" });
        // A child thread, another surface, and an unbounded value are not evidence.
        request("2026-09-18T21:30:00.000Z", { thread: CHILD, clientSurface: "codex_cli", clientVersion: "9.9.9" });
        request("2026-09-18T21:31:00.000Z", { thread: id, clientSurface: "codex_exec", clientVersion: "8.8.8" });
        request("2026-09-18T21:31:30.000Z", { thread: id, clientSurface: "codex_cli", clientVersion: "<script>" });
        request("2026-09-18T21:31:40.000Z", { thread: id, clientVersion: "7.7.7" });

        const result = await report(home, routerLog, { id });
        assert.equal(result.clientSurface, "codex_cli");
        assert.deepEqual(result.clientVersion, { version: "0.171.0-alpha.13", source: "http_user_agent" });
        assert.equal(isSessionDiagnosticsReport(result), true);
    } finally {
        cleanup();
    }
});

test("a managed session's report carries the origin the canonical pin ledger kept across a restart", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const id = "01a0b6c5-0000-7000-8000-000000000013";
        // A managed session whose rollout names no client and whose router
        // events are gone: the canonical pin ledger is the only origin left.
        const day = path.join(home, "sessions", "2026", "09", "18");
        writeFileSync(
            path.join(day, `rollout-2026-09-18T17-00-00-${id}.jsonl`),
            `${rolloutLine("2026-09-18T21:18:00.000Z", "session_meta", {
                id,
                session_id: id,
                thread_source: "user",
                cwd: "/tmp/repo",
                timestamp: "2026-09-18T21:18:00.000Z"
            })}\n`
        );
        const runDirectory = path.join(home, "run");
        mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
        chmodSync(runDirectory, 0o700);
        const pinsPath = path.join(runDirectory, "acp-pins.json");
        writeFileSync(
            pinsPath,
            JSON.stringify({
                schema: ACP_PIN_LEDGER_SCHEMA,
                pid: process.pid,
                updatedAt: "2026-09-18T21:19:00.000Z",
                pins: [
                    {
                        sessionId: id,
                        parentSessionId: null,
                        acpSessionId: null,
                        role: "worker",
                        provider: "claude",
                        model: "claude-sonnet-4-5",
                        reasoningEffort: null,
                        transport: "acp",
                        cwd: "/tmp/repo",
                        clientSurface: "codex_cli",
                        clientVersion: { version: "0.171.0", source: "http_user_agent", surface: "codex_cli" },
                        createdAt: "2026-09-18T21:18:00.000Z",
                        updatedAt: "2026-09-18T21:19:00.000Z",
                        closedAt: null
                    }
                ]
            }),
            { mode: 0o600 }
        );
        chmodSync(pinsPath, 0o600);

        const result = await report(home, routerLog, { id });
        assert.equal(result.clientSurface, "codex_cli");
        // The origin keeps the source the peer reported it from.
        assert.deepEqual(result.clientVersion, { version: "0.171.0", source: "http_user_agent" });
        assert.equal(isSessionDiagnosticsReport(result), true);
    } finally {
        cleanup();
    }
});

test("a managed session with no rollout restores the origin its own parentless pin kept", async () => {
    const { home, cleanup } = fixture();
    try {
        const id = "01a0b6c6-0000-7000-8000-000000000014";
        // A managed session whose rollout never reached the ledger: the peer
        // host's own report is the only evidence of the client that opened
        // it, and it is the session's own parentless pin.
        pinLedger(home, [
            {
                sessionId: id,
                parentSessionId: null,
                clientSurface: "codex_desktop",
                clientVersion: { version: "26.1212.42035", source: "http_user_agent", surface: "codex_desktop" }
            }
        ]);
        // No router evidence at all: the pin is the session's only origin.
        const result = await report(home, path.join(home, "run", "missing-router.err.log"), { id });
        assert.equal(result.clientSurface, "codex_desktop");
        // The origin keeps the source the peer reported it from.
        assert.deepEqual(result.clientVersion, { version: "26.1212.42035", source: "http_user_agent" });
    } finally {
        cleanup();
    }
});

test("a persisted pin version from another surface is not reported for a session or task", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const parent = "01a0b6ca-0000-7000-8000-000000000018";
        const worker = "01a0b6cb-0000-7000-8000-000000000019";
        pinLedger(home, [
            {
                sessionId: parent,
                parentSessionId: null,
                clientSurface: "codex_desktop",
                clientVersion: { version: "26.1212.42035", source: "http_user_agent", surface: "codex_vscode" }
            }
        ]);

        const session = await report(home, routerLog, { id: parent });
        assert.equal(session.clientSurface, "codex_desktop");
        assert.equal(session.clientVersion, undefined);

        const task = await report(home, routerLog, {
            id: worker,
            taskScope: {
                taskId: "task-mismatched-client-origin",
                parentSessionId: parent,
                workerSession: worker,
                startedAt: "2026-09-18T21:20:00.000Z",
                endedAt: "2026-09-18T21:32:48.000Z",
                sharedWorker: false
            }
        });
        assert.equal(task.clientSurface, "codex_desktop");
        assert.equal(task.clientVersion, undefined);
    } finally {
        cleanup();
    }
});

test("a managed session's client version is the request's, never the executor's session metadata", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const id = "01a0b6c7-0000-7000-8000-000000000015";
        // The executor wrote the rollout, so the build it recorded is the
        // executor's engine's, not the client's.
        const day = path.join(home, "sessions", "2026", "09", "18");
        writeFileSync(
            path.join(day, `rollout-2026-09-18T17-00-00-${id}.jsonl`),
            `${rolloutLine("2026-09-18T21:18:00.000Z", "session_meta", {
                id,
                session_id: id,
                thread_source: "user",
                model_provider: "local_model_router",
                cli_version: "0.170.0",
                originator: "codex_cli_rs",
                cwd: "/tmp/repo",
                timestamp: "2026-09-18T21:18:00.000Z"
            })}\n`
        );
        // The peer host that opened the session named itself and its build.
        pinLedger(home, [
            {
                sessionId: id,
                parentSessionId: null,
                clientSurface: "codex_desktop",
                clientVersion: { version: "26.1212.42035", source: "http_user_agent", surface: "codex_desktop" }
            }
        ]);
        // The request the peer host made is its own newest report.
        appendFileSync(
            routerLog,
            `\n${routerEvent("2026-09-18T21:18:10.000Z", {
                requestId: "req-managed",
                phase: "selected",
                role: null,
                thread: id,
                clientSurface: "codex_desktop",
                clientVersion: "27.0.0"
            })}\n`
        );
        const result = await report(home, routerLog, { id });
        // The client's own surface and build are the peer's report.
        assert.equal(result.clientSurface, "codex_desktop");
        assert.deepEqual(result.clientVersion, { version: "27.0.0", source: "http_user_agent" });
        // The executor's build stays the executor's own fact.
        assert.equal(result.threads.find((thread) => thread.id === id)?.cliVersion, "0.170.0");
    } finally {
        cleanup();
    }
});

test("a managed session with no reported version shows no client version, never the executor's build", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const id = "01a0b6ca-0000-7000-8000-000000000018";
        // The executor wrote the rollout, so the build it recorded is the
        // engine's, not the client's.
        const day = path.join(home, "sessions", "2026", "09", "18");
        writeFileSync(
            path.join(day, `rollout-2026-09-18T17-00-00-${id}.jsonl`),
            `${rolloutLine("2026-09-18T21:18:00.000Z", "session_meta", {
                id,
                session_id: id,
                thread_source: "user",
                model_provider: "local_model_router",
                cli_version: "0.170.0",
                originator: "codex_cli_rs",
                cwd: "/tmp/repo",
                timestamp: "2026-09-18T21:18:00.000Z"
            })}\n`
        );
        // The peer host named its client but reported no build of it.
        pinLedger(home, [
            {
                sessionId: id,
                parentSessionId: null,
                clientSurface: "codex_cli"
            }
        ]);
        const result = await report(home, routerLog, { id });
        assert.equal(result.clientSurface, "codex_cli");
        // The client reported no build of itself, so none is shown: the
        // executor's build is never presented as the client's version.
        assert.equal(result.clientVersion, undefined);
        // The executor's build stays the executor's own fact.
        assert.equal(result.threads.find((thread) => thread.id === id)?.cliVersion, "0.170.0");
    } finally {
        cleanup();
    }
});

test("a delegated task of a managed parent with no reported version carries no client version", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const parent = "01a0b6cb-0000-7000-8000-000000000019";
        const worker = "01a0b6cc-0000-7000-8000-000000000020";
        // The delegating session's rollout was written by the executor, and
        // the worker recorded a build of its own.
        codexSession(home, parent, "0.170.0");
        const day = path.join(home, "sessions", "2026", "09", "18");
        writeFileSync(
            path.join(day, `rollout-2026-09-18T16-00-00-${worker}.jsonl`),
            `${rolloutLine("2026-09-18T21:20:00.000Z", "session_meta", {
                id: worker,
                session_id: worker,
                thread_source: "user",
                model_provider: "local_model_router",
                cli_version: "0.171.0",
                originator: "codex_cli_rs",
                cwd: "/tmp/repo",
                timestamp: "2026-09-18T21:20:00.000Z"
            })}\n`
        );
        // The peer host named its client but reported no build of it.
        pinLedger(home, [
            {
                sessionId: parent,
                parentSessionId: null,
                clientSurface: "codex_cli"
            }
        ]);
        // The delegating session's own journal names the worker it started.
        coordinatorJournal(home, `local:orchestrator:repo:${parent}`, worker);

        const scoped = await report(home, routerLog, {
            id: worker,
            taskScope: {
                taskId: "task-managed",
                parentSessionId: `local:orchestrator:repo:${parent}`,
                workerSession: worker,
                startedAt: "2026-09-18T21:20:00.000Z",
                endedAt: "2026-09-18T21:32:48.000Z",
                sharedWorker: false
            }
        });
        assert.equal(scoped.clientSurface, "codex_cli");
        // Neither the delegating session's executor build nor the worker's
        // own build is the client's version.
        assert.equal(scoped.clientVersion, undefined);
    } finally {
        cleanup();
    }
});

test("a parent with no own rollout keeps its root pin's version, never a child's", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const parent = "01a0b6cd-0000-7000-8000-000000000021";
        const worker = "01a0b6ce-0000-7000-8000-000000000022";
        // The parent has no rollout of its own: only the delegated child's
        // rollout is in its evidence.
        const day = path.join(home, "sessions", "2026", "09", "18");
        writeFileSync(
            path.join(day, `rollout-2026-09-18T16-00-00-${worker}.jsonl`),
            [
                rolloutLine("2026-09-18T21:20:00.000Z", "session_meta", {
                    id: worker,
                    session_id: worker,
                    thread_source: "user",
                    model_provider: "local_model_router",
                    cli_version: "0.171.0",
                    originator: "codex_cli_rs",
                    cwd: "/tmp/repo",
                    timestamp: "2026-09-18T21:20:00.000Z"
                }),
                rolloutLine("2026-09-18T21:20:05.000Z", "event_msg", {
                    type: "task_started",
                    turn_id: "t-worker"
                }),
                rolloutLine("2026-09-18T21:32:00.000Z", "event_msg", {
                    type: "task_complete",
                    turn_id: "t-worker"
                })
            ].join("\n") + "\n"
        );
        // The parent's own parentless pin is the canonical origin. The
        // child's pin is the origin the child inherited: the same client,
        // and a newer build.
        pinLedger(home, [
            {
                sessionId: parent,
                parentSessionId: null,
                clientSurface: "codex_cli",
                clientVersion: { version: "0.170.5", source: "http_user_agent", surface: "codex_cli" }
            },
            {
                sessionId: worker,
                parentSessionId: parent,
                clientSurface: "codex_cli",
                clientVersion: { version: "0.172.0", source: "http_user_agent", surface: "codex_cli" }
            }
        ]);
        // The child pin links this rollout to the parent without any
        // coordinator journal evidence.
        // The child's later request reported the same client with a newer
        // build.
        appendFileSync(
            routerLog,
            `\n${routerEvent("2026-09-18T21:21:00.000Z", {
                requestId: "req-child",
                phase: "selected",
                role: null,
                thread: worker,
                clientSurface: "codex_cli",
                clientVersion: "0.173.0"
            })}\n`
        );

        const result = await report(home, routerLog, { id: parent });
        assert.equal(result.clientSurface, "codex_cli");
        // The parent's own root pin keeps the version: the child's pin and
        // the child's newer request never become the parent's.
        assert.deepEqual(result.clientVersion, { version: "0.170.5", source: "http_user_agent" });
    } finally {
        cleanup();
    }
});

test("a root's client version is the root host's request, never a child's newer version", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const root = "01a0b6c8-0000-7000-8000-000000000016";
        const child = "01a0b6c9-0000-7000-8000-000000000017";
        // The executor wrote the root's rollout, so the build it recorded
        // is the engine's, not the host's.
        const day = path.join(home, "sessions", "2026", "09", "18");
        writeFileSync(
            path.join(day, `rollout-2026-09-18T17-00-00-${root}.jsonl`),
            `${rolloutLine("2026-09-18T21:18:00.000Z", "session_meta", {
                id: root,
                session_id: root,
                thread_source: "user",
                model_provider: "local_model_router",
                cli_version: "0.170.0",
                originator: "codex_cli_rs",
                cwd: "/tmp/repo",
                timestamp: "2026-09-18T21:18:00.000Z"
            })}\n`
        );
        // The child's pin is the origin the child inherited: the same
        // surface, and a newer build than the host reported.
        pinLedger(home, [
            {
                sessionId: child,
                parentSessionId: root,
                clientSurface: "codex_cli",
                clientVersion: { version: "0.172.0", source: "http_user_agent", surface: "codex_cli" }
            }
        ]);
        // The host's own request reported its build; the child's later
        // request reported the same surface with a newer build.
        appendFileSync(
            routerLog,
            `\n${routerEvent("2026-09-18T21:18:10.000Z", {
                requestId: "req-root",
                phase: "selected",
                role: null,
                thread: root,
                clientSurface: "codex_cli",
                clientVersion: "0.171.0"
            })}\n`
        );
        appendFileSync(
            routerLog,
            `\n${routerEvent("2026-09-18T21:19:10.000Z", {
                requestId: "req-child",
                phase: "selected",
                role: null,
                thread: child,
                clientSurface: "codex_cli",
                clientVersion: "0.173.0"
            })}\n`
        );

        const result = await report(home, routerLog, { id: root });
        assert.equal(result.clientSurface, "codex_cli");
        // The root host's own request version: not the executor's metadata
        // and not the child's newer version.
        assert.deepEqual(result.clientVersion, { version: "0.171.0", source: "http_user_agent" });
        // The executor's build stays the executor's own fact.
        assert.equal(result.threads.find((thread) => thread.id === root)?.cliVersion, "0.170.0");
    } finally {
        cleanup();
    }
});

test("a native host's report names the client but carries no client version: its hook contract reports no build", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const native = (client: string, hostId: string, at: string): void =>
            appendFileSync(
                routerLog,
                `\n${routerEvent(at, {
                    requestId: `req-${hostId}`,
                    phase: "native_session",
                    origin: "native_session",
                    thread: `native:${client}:${hostId}`,
                    clientSurface: client,
                    outcome: "start",
                    provider: "anthropic",
                    model: "claude-opus-5-6"
                })}\n`
            );
        native("claude_code", "d470aaad-4f50-4d7b-8f3e-c2c08fd43276", "2026-09-18T21:18:10.000Z");
        native("copilot_cli", "copilot-0000-0000-0000-000000000001", "2026-09-18T21:18:20.000Z");
        native("antigravity_ide", "8f699f76-2237-4d71-9b0c-54d3b617efa5", "2026-09-18T21:18:30.000Z");

        for (const [client, hostId] of [
            ["claude_code", "d470aaad-4f50-4d7b-8f3e-c2c08fd43276"],
            ["copilot_cli", "copilot-0000-0000-0000-000000000001"],
            ["antigravity_ide", "8f699f76-2237-4d71-9b0c-54d3b617efa5"]
        ] as const) {
            const result = await report(home, routerLog, { id: `native:${client}:${hostId}` });
            assert.equal(result.clientSurface, client);
            // The host's own hook contract carries no build of the host.
            assert.equal(result.clientVersion, undefined);
            assert.equal(isSessionDiagnosticsReport(result), true);
        }
    } finally {
        cleanup();
    }
});

test("a browser chat's report carries no client version: the browser reports no client build", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const hostId = "0123456789abcdef01234567";
        appendFileSync(
            routerLog,
            `\n${routerEvent("2026-09-18T21:18:10.000Z", {
                requestId: "req-chatgpt",
                phase: "native_session",
                origin: "native_session",
                thread: `native:chatgpt:${hostId}`,
                clientSurface: "chatgpt",
                outcome: "start"
            })}\n`
        );
        const result = await report(home, routerLog, { id: `native:chatgpt:${hostId}` });
        assert.equal(result.clientSurface, "chatgpt");
        assert.equal(result.clientVersion, undefined);
    } finally {
        cleanup();
    }
});

test("a delegated task's report carries the client version the delegating session reported", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const request = (at: string, fields: Record<string, unknown>): void =>
            appendFileSync(routerLog, `\n${routerEvent(at, { requestId: `req-${at}`, phase: "selected", role: null, ...fields })}\n`);
        // The Codex app names itself in the request that opened the session
        // that delegated the task.
        request("2026-09-18T21:18:10.000Z", { thread: ROOT, clientSurface: "codex_desktop", clientVersion: "0.171.0" });
        // The worker is not the client: the request the worker made never
        // speaks for the task's client.
        request("2026-09-18T21:18:30.000Z", { thread: CHILD, clientSurface: "codex_desktop", clientVersion: "9.9.9" });
        const scoped = await report(home, routerLog, {
            id: CHILD,
            taskScope: {
                taskId: "task-1",
                parentSessionId: ROOT,
                workerSession: CHILD,
                startedAt: "2026-09-18T21:20:00.000Z",
                endedAt: "2026-09-18T21:32:48.000Z",
                sharedWorker: false
            }
        });
        assert.equal(scoped.clientSurface, "codex_desktop");
        assert.deepEqual(scoped.clientVersion, { version: "0.171.0", source: "http_user_agent" });
    } finally {
        cleanup();
    }
});

test("a delegated task's report carries the version the delegating Codex CLI recorded about itself", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const parent = "01a0b6d2-0000-7000-8000-000000000021";
        codexSession(home, parent, "0.171.0");
        const scoped = await report(home, routerLog, {
            id: CHILD,
            taskScope: {
                taskId: "task-2",
                parentSessionId: parent,
                workerSession: CHILD,
                startedAt: "2026-09-18T21:20:00.000Z",
                endedAt: "2026-09-18T21:32:48.000Z",
                sharedWorker: false
            }
        });
        assert.equal(scoped.clientSurface, "codex_cli");
        assert.deepEqual(scoped.clientVersion, { version: "0.171.0", source: "codex_session_meta" });
    } finally {
        cleanup();
    }
});

test("a delegated task's report carries the delegating client's version, never the worker's own CLI version", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const parent = "01a0b6d5-0000-7000-8000-000000000024";
        const worker = "01a0b6d4-0000-7000-8000-000000000025";
        // The delegating Codex CLI recorded the build it ran.
        codexSession(home, parent, "0.170.0");
        // The task ran in a worker session of its own, whose rollout
        // recorded the build its own engine ran. The worker's rollout is
        // read first, so a reading that took the first root thread of the
        // delegating session's evidence would pick the worker's build.
        const day = path.join(home, "sessions", "2026", "09", "18");
        writeFileSync(
            path.join(day, `rollout-2026-09-18T16-00-00-${worker}.jsonl`),
            [
                rolloutLine("2026-09-18T21:20:00.000Z", "session_meta", {
                    id: worker,
                    session_id: worker,
                    thread_source: "user",
                    model_provider: "local_model_router",
                    cli_version: "0.171.0",
                    originator: "codex_cli_rs",
                    cwd: "/tmp/repo",
                    timestamp: "2026-09-18T21:20:00.000Z"
                }),
                rolloutLine("2026-09-18T21:20:05.000Z", "event_msg", {
                    type: "task_started",
                    turn_id: "t-worker"
                }),
                rolloutLine("2026-09-18T21:32:00.000Z", "event_msg", {
                    type: "task_complete",
                    turn_id: "t-worker"
                })
            ].join("\n") + "\n"
        );
        // The delegating session's own journal names the worker it started.
        coordinatorJournal(home, `local:orchestrator:repo:${parent}`, worker);

        const scoped = await report(home, routerLog, {
            id: worker,
            taskScope: {
                taskId: "task-parented",
                parentSessionId: `local:orchestrator:repo:${parent}`,
                workerSession: worker,
                startedAt: "2026-09-18T21:20:00.000Z",
                endedAt: "2026-09-18T21:32:48.000Z",
                sharedWorker: false
            }
        });
        assert.equal(scoped.clientSurface, "codex_cli");
        // The delegating client's own build, and never the worker's.
        assert.deepEqual(scoped.clientVersion, { version: "0.170.0", source: "codex_session_meta" });
        // The worker's own build stays the worker's own fact.
        assert.equal(scoped.threads.find((thread) => thread.id === worker)?.cliVersion, "0.171.0");

        // The delegating session's own report speaks for the same client.
        const delegating = await report(home, routerLog, { id: parent });
        assert.equal(delegating.clientSurface, "codex_cli");
        assert.deepEqual(delegating.clientVersion, { version: "0.170.0", source: "codex_session_meta" });
    } finally {
        cleanup();
    }
});

test("a delegated task whose delegating session named no client carries no client version", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const request = (at: string, fields: Record<string, unknown>): void =>
            appendFileSync(routerLog, `\n${routerEvent(at, { requestId: `req-${at}`, phase: "selected", role: null, ...fields })}\n`);
        // The worker's own client is never promoted to the task's client.
        request("2026-09-18T21:20:30.000Z", { thread: CHILD, clientSurface: "codex_cli", clientVersion: "8.8.8" });
        const scoped = await report(home, routerLog, {
            id: CHILD,
            taskScope: {
                taskId: "task-3",
                parentSessionId: "01a0b6d3-0000-7000-8000-000000000022",
                workerSession: CHILD,
                startedAt: "2026-09-18T21:20:00.000Z",
                endedAt: "2026-09-18T21:32:48.000Z",
                sharedWorker: false
            }
        });
        assert.equal(scoped.clientSurface, null);
        assert.equal(scoped.clientVersion, undefined);
    } finally {
        cleanup();
    }
});
