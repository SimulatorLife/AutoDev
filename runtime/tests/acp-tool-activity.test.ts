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
        unmatchedCalls: 0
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
        unmatchedCalls: 0
    });
    const third = collector.startTurn();
    third.observe({ sessionUpdate: "tool_call", toolCallId: "third", title: "private", status: "completed" });
    assert.equal(third.evidence(false)?.coverage, "partial");
    assert.equal(third.evidence(true)?.coverage, "reported");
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
