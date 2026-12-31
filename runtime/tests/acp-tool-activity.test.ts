import assert from "node:assert/strict";
import test from "node:test";

import { AcpToolActivityCollector } from "../src/xacpx/tool-activity.ts";

test("tool observations distinguish missing, unmatched, replayed and contradictory evidence across turns", () => {
    const collector = new AcpToolActivityCollector();
    const first = collector.startTurn();
    assert.equal(first.evidence(true), null);
    first.observe({ sessionUpdate: "tool_call_update", toolCallId: "later", status: "completed" });
    first.observe({ sessionUpdate: "tool_call", toolCallId: "later", title: "private", status: "pending" });
    assert.deepEqual(first.evidence(true), {
        coverage: "reported",
        observedCalls: 1,
        completedCalls: 1,
        failedCalls: 0,
        cancelledCalls: 0,
        unknownOutcomes: 0,
        unmatchedCalls: 0,
        runningMs: null
    });
    const second = collector.startTurn();
    second.observe({ sessionUpdate: "tool_call", toolCallId: "later", title: "replayed", status: "completed" });
    second.observe({ sessionUpdate: "tool_call", toolCallId: "next", title: "private", status: "completed" });
    second.observe({ sessionUpdate: "tool_call_update", toolCallId: "next", status: "failed" });
    assert.deepEqual(second.evidence(true), {
        coverage: "partial",
        observedCalls: 1,
        completedCalls: 0,
        failedCalls: 0,
        cancelledCalls: 0,
        unknownOutcomes: 1,
        unmatchedCalls: 0,
        runningMs: null
    });
    const third = collector.startTurn();
    third.observe({ sessionUpdate: "tool_call", toolCallId: "third", title: "private", status: "completed" });
    assert.equal(third.evidence(false)?.coverage, "partial");
    assert.equal(third.evidence(true)?.coverage, "reported");
});

test("running tool progress counts distinct calls and ignores replays from an earlier turn", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1000 });
    const collector = new AcpToolActivityCollector();
    const first = collector.startTurn();
    assert.equal(first.progress(), null);
    first.observe({ sessionUpdate: "tool_call", toolCallId: "one", title: "Read file", status: "pending" });
    first.observe({ sessionUpdate: "tool_call", toolCallId: "two", title: "Read file", status: "pending" });
    t.mock.timers.setTime(2000);
    first.observe({ sessionUpdate: "tool_call_update", toolCallId: "one", status: "completed" });
    assert.deepEqual(first.progress(), { toolCalls: 2, lastToolActivityAt: new Date(2000).toISOString(), openToolCalls: 1 });
    // A repeated outcome closes nothing twice, and an outcome with no start opens nothing.
    first.observe({ sessionUpdate: "tool_call_update", toolCallId: "one", status: "completed" });
    first.observe({ sessionUpdate: "tool_call_update", toolCallId: "unannounced", status: "in_progress" });
    assert.equal(first.progress()?.openToolCalls, 1);
    first.observe({ sessionUpdate: "tool_call_update", toolCallId: "two", status: "failed" });
    assert.equal(first.progress()?.openToolCalls, 0);

    const second = collector.startTurn();
    second.observe({ sessionUpdate: "tool_call_update", toolCallId: "two", status: "completed" });
    assert.equal(second.progress(), null);
});

test("time with a tool running counts overlapping calls once and is unknown when a call was not timed", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 0 });
    const collector = new AcpToolActivityCollector();
    const report = (turn: ReturnType<typeof collector.startTurn>, at: number, toolCallId: string, status: "pending" | "completed", isNew = false) => {
        t.mock.timers.setTime(at);
        turn.observe(
            isNew ? { sessionUpdate: "tool_call", toolCallId, title: "private", status } : { sessionUpdate: "tool_call_update", toolCallId, status }
        );
    };
    const timed = collector.startTurn();
    report(timed, 1000, "a", "pending", true);
    report(timed, 2000, "b", "pending", true);
    report(timed, 4000, "a", "completed");
    report(timed, 5000, "b", "completed");
    report(timed, 9000, "c", "pending", true);
    assert.equal(timed.evidence(true)?.runningMs, null, "a call without an outcome");
    report(timed, 9500, "c", "completed");
    assert.equal(timed.evidence(true)?.runningMs, 4500);
    assert.equal(timed.evidence(false)?.runningMs, null, "a turn that did not finish");
    const instant = collector.startTurn();
    report(instant, 10_000, "d", "completed", true);
    assert.equal(instant.evidence(true)?.runningMs, null, "a call first reported with its outcome");
});

test("tool observation capacity is bounded without counting overflow as zero or a completed call", () => {
    const collector = new AcpToolActivityCollector();
    const turn = collector.startTurn();
    for (let id = 0; id < 8200; id++) turn.observe({ sessionUpdate: "tool_call", toolCallId: String(id), title: "private" });
    const evidence = turn.evidence(true);
    assert.equal(evidence?.coverage, "partial");
    assert.equal(evidence.observedCalls, 8192);
    assert.equal(evidence.unknownOutcomes, 8192);
    assert.equal(evidence.completedCalls, 0);
    const next = collector.startTurn();
    next.observe({ sessionUpdate: "tool_call", toolCallId: "overflow", title: "private" });
    assert.equal(next.evidence(true)?.coverage, "partial");
    assert.equal(next.evidence(true)?.observedCalls, 0);
});
