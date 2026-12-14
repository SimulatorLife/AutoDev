import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import type { AcpPinRecord, SessionRouterEventRow } from "@simulatorlife/autodev-core";

import { matchThreadAcpPin } from "../../src/diagnostics/acp-pins.ts";
import {
    readRouterEvents,
    routerEventsForPin,
    routerEventsForThread,
    routerLogFiles,
    summarizeRouter,
    summarizeRouterForPin
} from "../../src/diagnostics/router-events.ts";
import { traceThread } from "../../src/diagnostics/thread-tracer.ts";
import { CHILD, fixture, routerEvent } from "./fixture.ts";

function childTrace(home: string) {
    const file = path.join(home, "sessions", "2026", "09", "18", `rollout-2026-09-18T17-00-00-${CHILD}.jsonl`);
    return traceThread(file, { items: false });
}

test("the rotated logs are read with the live one, newest file first", () => {
    const { routerLog, cleanup } = fixture();
    try {
        const rotated = `${routerLog}.1`;
        writeFileSync(
            rotated,
            `${routerEvent("2026-09-18T21:19:00.000Z", {
                requestId: "req-old",
                phase: "selected",
                provider: "claude"
            })}\n`
        );
        const files = routerLogFiles(routerLog);
        assert.equal(files.length, 2);
        assert.equal(files[0], routerLog);
        assert.equal(files[1], rotated);
    } finally {
        cleanup();
    }
});

test("a router log that does not exist is not an error", () => {
    assert.deepEqual(routerLogFiles("/nowhere/codex-model-router.launchd.err.log"), []);
});

test("router events are read in order and array records are skipped", async () => {
    const { routerLog, cleanup } = fixture();
    try {
        const nestedEvent = routerEvent("2026-09-18T21:22:00.000Z", {
            requestId: "req-array",
            phase: "selected"
        });
        appendFileSync(routerLog, `\n[${nestedEvent}]\n`);

        const rows = readRouterEvents(routerLog, "2026-09-18T00:00:00.000Z", "2026-09-19T00:00:00.000Z");
        assert.equal(rows.length, 4);
        assert.deepEqual(
            rows.map((row) => row.requestId),
            ["req-a", "req-a", "req-b", "req-b"]
        );
    } finally {
        cleanup();
    }
});

test("an event outside the window is not read", async () => {
    const { routerLog, cleanup } = fixture();
    try {
        const rows = readRouterEvents(routerLog, "2026-09-18T21:20:30.000Z", "2026-09-18T21:26:00.000Z");
        assert.equal(rows.length, 2);
        assert.deepEqual(
            rows.map((row) => row.requestId),
            ["req-a", "req-b"]
        );
    } finally {
        cleanup();
    }
});

test("a thread's requests are summarized by provider, with the failures named", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const rows = readRouterEvents(routerLog, "2026-09-18T00:00:00.000Z", "2026-09-19T00:00:00.000Z");
        const summary = summarizeRouter(childTrace(home), rows, false);
        assert.equal(summary.requests, 2);
        assert.equal(summary.matchedBy, "model-window");
        assert.deepEqual(summary.providerSequence, ["antigravity", "claude"]);
        assert.deepEqual(summary.modelSequence, ["gemini", "sonnet"]);
        assert.equal(summary.failures.length, 1);
        assert.equal(summary.failures[0]?.provider, "antigravity");
        assert.equal(summary.failures[0]?.status, 502);
    } finally {
        cleanup();
    }
});

test("an event that names its thread matches exactly and never by window", async () => {
    const { home, routerLog, cleanup } = fixture();
    try {
        const rows = readRouterEvents(routerLog, "2026-09-18T00:00:00.000Z", "2026-09-19T00:00:00.000Z");
        const trace = childTrace(home);
        const named = rows.map((row) => ({ ...row, thread: trace.id }));
        const summary = summarizeRouter({ ...trace, start: null, end: null }, named, false);
        assert.equal(summary.matchedBy, "thread");
        assert.equal(summary.requests, 2);

        const otherThread = rows.map((row) => ({
            ...row,
            thread: "another-thread"
        }));
        const exact = routerEventsForThread({ ...trace, start: null, end: null }, otherThread);
        assert.deepEqual(exact, []);
    } finally {
        cleanup();
    }
});

test("skips, retries, exhaustion waits and transport errors are counted", async () => {
    const { home, cleanup } = fixture();
    try {
        const directory = path.join(home, "run");
        const log = path.join(directory, "router.err.log");
        writeFileSync(
            log,
            [
                routerEvent("2026-09-18T21:20:00.000Z", {
                    requestId: "req-s",
                    phase: "selected",
                    provider: "claude",
                    requestedModel: "autodev/worker"
                }),
                routerEvent("2026-09-18T21:20:01.000Z", {
                    requestId: "req-s",
                    phase: "skipped",
                    provider: "claude",
                    reason: "probe_unavailable",
                    elapsedMs: 12
                }),
                routerEvent("2026-09-18T21:20:02.000Z", {
                    requestId: "req-r",
                    phase: "retry",
                    provider: "claude",
                    requestedModel: "autodev/worker"
                }),
                routerEvent("2026-09-18T21:20:03.000Z", {
                    requestId: "req-e",
                    phase: "exhaustion_wait",
                    provider: "claude",
                    requestedModel: "autodev/worker",
                    elapsedMs: 1500
                }),
                routerEvent("2026-09-18T21:20:04.000Z", {
                    requestId: "req-t",
                    phase: "transport_error",
                    provider: "claude",
                    requestedModel: "autodev/worker"
                })
            ].join("\n")
        );
        const rows = readRouterEvents(log, "2026-09-18T00:00:00.000Z", "2026-09-19T00:00:00.000Z");
        const summary = summarizeRouter(childTrace(home), rows, false);
        assert.equal(summary.skipped?.length, 1);
        assert.equal(summary.skipped?.[0]?.reason, "probe_unavailable");
        assert.equal(summary.retries, 1);
        assert.equal(summary.exhaustionWaits?.count, 1);
        assert.equal(summary.transportErrors, 1);
    } finally {
        cleanup();
    }
});

test("a router event carries the allocation verdict of its request", async () => {
    const { routerLog, cleanup } = fixture();
    try {
        appendFileSync(
            routerLog,
            `\n${routerEvent("2026-09-18T21:30:00.000Z", {
                requestId: "req-allocation",
                phase: "selected",
                provider: "codex",
                model: "gpt-6-luna",
                allocation: [
                    {
                        provider: "claude",
                        model: "claude-opus-5-5",
                        status: "excluded",
                        reason: "quota_exhausted",
                        detail: "quota exhausted (all_models, weekly)"
                    },
                    {
                        provider: "codex",
                        model: "gpt-6-luna",
                        status: "selected",
                        reason: null,
                        detail: null
                    }
                ]
            })}\n`
        );
        const rows = readRouterEvents(routerLog, "2026-09-18T00:00:00.000Z", "2026-09-19T00:00:00.000Z");
        const row = rows.find((entry) => entry.requestId === "req-allocation");
        assert.ok(row, "the allocation event is read");
        // The event is the request's own record, so it carries the decision that
        // produced it: which provider served the request, and why the others did
        // not.
        assert.deepEqual(row?.allocation, [
            {
                provider: "claude",
                model: "claude-opus-5-5",
                status: "excluded",
                reason: "quota_exhausted",
                detail: "quota exhausted (all_models, weekly)"
            },
            {
                provider: "codex",
                model: "gpt-6-luna",
                status: "selected",
                reason: null,
                detail: null
            }
        ]);
    } finally {
        cleanup();
    }
});

test("an allocation the reader cannot understand is dropped, not guessed", async () => {
    const { routerLog, cleanup } = fixture();
    try {
        appendFileSync(
            routerLog,
            `\n${routerEvent("2026-09-18T21:31:00.000Z", {
                requestId: "req-unknown-allocation",
                phase: "selected",
                provider: "codex",
                allocation: [{ provider: "codex", status: "excluded", reason: "a_reason_this_build_does_not_know" }, { status: "selected" }]
            })}\n`
        );
        const rows = readRouterEvents(routerLog, "2026-09-18T00:00:00.000Z", "2026-09-19T00:00:00.000Z");
        const row = rows.find((entry) => entry.requestId === "req-unknown-allocation");
        assert.ok(row, "the event is still read");
        // A reason this build does not know is not one it may publish, and a
        // candidate without a provider is not a candidate.
        assert.deepEqual(row?.allocation, [
            {
                provider: "codex",
                model: null,
                status: "excluded",
                reason: null,
                detail: null
            }
        ]);
    } finally {
        cleanup();
    }
});

test("summarizeRouter and summarizeRouterForPin handle ACP pin fallback and matched pin events consistently", () => {
    const { home, routerLog, cleanup } = fixture();
    const pin: AcpPinRecord = {
        sessionId: "child-worker-pin-1",
        parentSessionId: "parent-1",
        acpSessionId: "acp-session-9",
        role: "worker",
        provider: "claude",
        model: "claude-opus-5-5",
        reasoningEffort: "medium",
        transport: "acp",
        cwd: "/tmp/AutoDev",
        createdAt: "2026-09-18T21:00:00.000Z",
        updatedAt: "2026-09-18T21:00:00.000Z",
        closedAt: null
    };
    try {
        const rows = readRouterEvents(routerLog, "2026-09-18T00:00:00.000Z", "2026-09-19T00:00:00.000Z");
        const emptyPin = summarizeRouterForPin(pin, rows, true);
        assert.equal(emptyPin.matchedBy, "acp-pin");
        assert.equal(emptyPin.pinSessionId, pin.sessionId);
        assert.equal(emptyPin.pinRole, pin.role);
        assert.equal(emptyPin.pinTransport, pin.transport);
        assert.deepEqual(emptyPin.providerSequence, ["claude"]);
        assert.deepEqual(emptyPin.modelSequence, ["claude-opus-5-5"]);
        assert.deepEqual(emptyPin.events, []);

        const threadPinFallback = summarizeRouter(childTrace(home), [], false, pin);
        assert.equal(threadPinFallback.matchedBy, "acp-pin");
        assert.equal(threadPinFallback.pinSessionId, pin.sessionId);
        assert.deepEqual(threadPinFallback.providerSequence, ["claude"]);

        writeFileSync(
            routerLog,
            routerEvent("2026-09-18T21:20:01.000Z", {
                thread: "acp-session-9",
                requestId: "req-pin-1",
                phase: "retry",
                provider: "claude",
                requestedModel: "autodev/worker"
            })
        );
        const pinRows = readRouterEvents(routerLog, "2026-09-18T00:00:00.000Z", "2026-09-19T00:00:00.000Z");
        const matchedPin = summarizeRouterForPin(pin, pinRows, true);
        assert.equal(matchedPin.matchedBy, "thread");
        assert.equal(matchedPin.pinSessionId, pin.sessionId);
        assert.equal(matchedPin.retries, 1);
        assert.deepEqual(matchedPin.providerSequence, ["claude"]);
        assert.deepEqual(matchedPin.modelSequence, ["claude-opus-5-5"]);
        assert.equal(matchedPin.events?.length, 1);
    } finally {
        cleanup();
    }
});

test("indexed router event and ACP pin lookups preserve order, priority, and cache invalidation on growth", () => {
    const { home, cleanup } = fixture();
    try {
        const trace = { ...childTrace(home), id: "thread-a", sessionId: "session-a", model: "gpt-5" };
        const baseRow: Omit<SessionRouterEventRow, "at" | "thread" | "requestId"> = {
            phase: "selected",
            role: null,
            provider: "codex",
            model: "gpt-5",
            requestedModel: "gpt-5",
            outcome: "success",
            status: 200,
            failureClass: null,
            denialReason: null,
            reason: null,
            spawnFailureReason: null,
            elapsedMs: 10,
            toolCalls: 0,
            selection: null
        };
        const rows: SessionRouterEventRow[] = [
            { ...baseRow, at: "2026-09-18T21:20:03.000Z", thread: null, requestId: "req-unthreaded-later" },
            { ...baseRow, at: "2026-09-18T21:20:01.000Z", thread: "thread-a", requestId: "req-named-1" },
            { ...baseRow, at: "2026-09-18T21:20:00.000Z", thread: null, requestId: "req-unthreaded-earlier" },
            { ...baseRow, at: "2026-09-18T21:20:02.000Z", thread: null, requestId: "req-wrong-model", requestedModel: "other" }
        ];
        assert.deepEqual(
            routerEventsForThread(trace, rows).map((entry) => entry.requestId),
            ["req-unthreaded-later", "req-named-1", "req-unthreaded-earlier"]
        );
        rows.push({ ...baseRow, at: "2026-09-18T21:20:04.000Z", thread: "thread-a", requestId: "req-named-appended" });
        assert.deepEqual(
            routerEventsForThread(trace, rows).map((entry) => entry.requestId),
            ["req-unthreaded-later", "req-named-1", "req-unthreaded-earlier", "req-named-appended"]
        );

        const pinBase: Omit<AcpPinRecord, "sessionId" | "acpSessionId"> = {
            parentSessionId: null,
            role: "worker",
            provider: "codex",
            model: "gpt-5",
            reasoningEffort: "medium",
            transport: "acp",
            cwd: "/tmp/AutoDev",
            createdAt: "2026-09-18T21:00:00.000Z",
            updatedAt: "2026-09-18T21:00:00.000Z",
            closedAt: null
        };
        const sessionPin: AcpPinRecord = { ...pinBase, sessionId: "session-a", acpSessionId: "acp-other" };
        const threadPin: AcpPinRecord = { ...pinBase, sessionId: "session-other", acpSessionId: "thread-a" };
        const pins: AcpPinRecord[] = [sessionPin];
        assert.equal(matchThreadAcpPin({ id: "thread-a", sessionId: "session-a" }, pins), sessionPin);
        pins.push(threadPin);
        assert.equal(matchThreadAcpPin({ id: "thread-a", sessionId: "session-a" }, pins), threadPin);
        assert.deepEqual(
            routerEventsForPin({ ...pinBase, sessionId: "thread-a", acpSessionId: null }, rows).map((entry) => entry.requestId),
            ["req-named-1", "req-named-appended"]
        );
    } finally {
        cleanup();
    }
});
