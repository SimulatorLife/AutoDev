import assert from "node:assert/strict";
import test from "node:test";

import { MetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";

import { GOAL_CONTINUE_BRIDGE_TOOL } from "../src/mcp/chatgpt-goal-ui.ts";
import {
    configureCommandExecutionTelemetry,
    configureExternalMcpTelemetry,
    getFinishedSpans,
    recordCommandCleanupOutcome,
    recordCommandDenial,
    recordCommandExecutionSpan,
    recordToolCallSpan,
    resetTelemetryForTest,
    setTestExporter,
    setTestMetricReader,
    shutdownTelemetryForTest
} from "../src/mcp/mcp-telemetry.ts";
import { goalControlCallKind, goalControlCorrelationId } from "../src/mcp/workspace-control.ts";
import { GOAL_CONTINUE_TOOL } from "../src/shared/tool-names.ts";

class CollectingMetricReader extends MetricReader {
    protected async onForceFlush(): Promise<void> {}
    protected async onShutdown(): Promise<void> {}
}

const exporter = new InMemorySpanExporter();

/**
The shared MCP gateway is the producer of the `tools/call` observation, so
a test that records one declares the gateway first. A process that declares
no producer exports nothing.
*/
function declareGatewayProducer(): void {
    configureExternalMcpTelemetry("pooled", "http://127.0.0.1:4318/v1/traces", {});
}

test.before(async () => {
    await shutdownTelemetryForTest();
    setTestExporter(exporter);
    declareGatewayProducer();
});

test.afterEach(() => resetTelemetryForTest());

test.after(async () => {
    await shutdownTelemetryForTest();
    setTestExporter(null);
});

test("a gateway tools/call span carries verified role, workspace, session, provider and model", async () => {
    await recordToolCallSpan(
        "read_text_file",
        async () => ({ status: "ok" }),
        { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" },
        {
            server: "filesystem",
            toolName: "read_text_file",
            role: "explorer",
            workspace: "owner/repository",
            sessionId: "019a-session_1",
            provider: "minimax",
            model: "MiniMax-M3",
            goalId: "7ff4f08e-1336-4fac-87a3-f09e84f203b6"
        }
    );
    const [span] = getFinishedSpans();
    assert.ok(span);
    assert.equal(span.name, "tools/call read_text_file");
    assert.equal(span.attributes["autodev.mcp.server"], "filesystem");
    assert.equal(span.attributes["autodev.mcp.tool.name"], "read_text_file");
    assert.equal(span.attributes["autodev.agent.role"], "explorer");
    assert.equal(span.attributes["autodev.workspace"], "owner/repository");
    assert.equal(span.attributes["autodev.session.id"], "019a-session_1");
    assert.equal(span.attributes["gen_ai.provider.name"], "minimax");
    assert.equal(span.attributes["gen_ai.request.model"], "MiniMax-M3");
    assert.equal(span.attributes["autodev.goal.id"], "7ff4f08e-1336-4fac-87a3-f09e84f203b6");
    // The propagated parent is honoured, so the span joins the caller's trace.
    assert.equal(span.spanContext().traceId, "0af7651916cd43dd8448eb211c80319c");
});

test("unverifiable correlation is Not observed, never a placeholder or a raw path", async () => {
    await recordToolCallSpan("write_file", async () => ({ status: "ok" }), undefined, {
        role: "unknown",
        workspace: "/Users/someone/private-project",
        sessionId: "process-fallback",
        goalId: "private-goal-objective"
    });
    await recordToolCallSpan("write_file", async () => ({ status: "ok" }));
    const spans = getFinishedSpans();
    assert.equal(spans.length, 2);
    for (const span of spans) {
        for (const key of ["autodev.agent.role", "autodev.workspace", "autodev.session.id", "autodev.goal.id"])
            assert.equal(Object.hasOwn(span.attributes, key), false, key);
        assert.ok(!JSON.stringify(span.attributes).includes("private-project"), "a raw workspace path reached the span");
    }
});

test("correlation never changes the call's outcome or adds its content", async () => {
    const outcome = await recordToolCallSpan(
        "search",
        async () => ({ status: "error", errorType: "tool_error" }),
        { arguments: "private-arguments" },
        { role: "worker", workspace: "owner/repository", sessionId: "session-2" }
    );
    assert.deepEqual(outcome, { status: "error", errorType: "tool_error" });
    const [span] = getFinishedSpans();
    assert.ok(span);
    assert.equal(span.attributes["error.type"], "tool_error");
    assert.ok(!JSON.stringify(span.attributes).includes("private-arguments"));
});

test("goal mutation result links its exact incarnation without exposing arguments", async () => {
    const goalId = "45ea1579-ef8a-4706-a3d9-b251e65fccd3";
    await recordToolCallSpan(
        "workspace_goals__set_goal",
        async () => ({ status: "ok", resultGoalId: goalId }),
        { goalId: "caller-supplied", objective: "private-objective" },
        { server: "workspace", sessionId: "native:chatgpt:1234567890abcdef12345678" }
    );
    await recordToolCallSpan("workspace__render_goal_probe", async () => ({ status: "ok" }), { goalId });
    const [registered, diagnostic] = getFinishedSpans();
    assert.equal(registered?.attributes["autodev.goal.id"], goalId);
    assert.equal(diagnostic?.attributes["autodev.goal.id"], undefined);
    assert.doesNotMatch(JSON.stringify(getFinishedSpans().map((span) => span.attributes)), /private-objective|caller-supplied/u);
});

test("goal control spans do not attribute stale continuation calls to a replacement goal", async () => {
    const oldGoalId = "45ea1579-ef8a-4706-a3d9-b251e65fccd3";
    const goalId = "7ff4f08e-1336-4fac-87a3-f09e84f203b6";
    const oldDispatch = "345ea157-ef8a-4706-a3d9-b251e65fccd3";
    const dispatchId = "245ea157-ef8a-4706-a3d9-b251e65fccd3";
    const settledDispatch = "145ea157-ef8a-4706-a3d9-b251e65fccd3";
    const token = "345ea157-ef8a-4706-a3d9-b251e65fccd4";
    const original = { revision: 1, goal: { id: oldGoalId, inFlightDispatch: { dispatchId: oldDispatch }, recentDispatches: [] } };
    const replacement = {
        revision: 4,
        goal: { id: goalId, inFlightDispatch: { dispatchId }, recentDispatches: [{ dispatchId: settledDispatch }] }
    };
    const claim = (id: string, expectedRevision: number) => ({ action: "claim", dispatchId: id, permit: token, expectedRevision });
    const settle = (id: string) => ({ action: "settle", dispatchId: id, settlementToken: token, outcome: "acknowledged" });
    const cases = [
        { tool: "get_goal", args: {}, expected: goalId, kind: "diagnostic" },
        { tool: "get_goal", args: { dispatchId }, expected: goalId, kind: "operation" },
        { tool: "get_goal", args: { dispatchId: oldDispatch }, expected: null, kind: "operation" },
        { tool: "get_goal", args: { dispatchId: "invalid" }, expected: null, kind: "operation" },
        { tool: "get_goal", args: null, expected: null, kind: null },
        { tool: "get_goal", args: { enrollmentChallenge: "a".repeat(32) }, expected: null, kind: null },
        { tool: GOAL_CONTINUE_TOOL, args: { expectedRevision: 4 }, expected: goalId, kind: "operation" },
        { tool: GOAL_CONTINUE_TOOL, args: { expectedRevision: 1 }, expected: null, kind: null },
        { tool: GOAL_CONTINUE_BRIDGE_TOOL, args: claim(dispatchId, 4), expected: goalId, kind: "operation" },
        { tool: GOAL_CONTINUE_BRIDGE_TOOL, args: claim(oldDispatch, 4), expected: null, kind: "operation" },
        { tool: GOAL_CONTINUE_BRIDGE_TOOL, args: claim(dispatchId, 1), expected: null, kind: "operation" },
        { tool: GOAL_CONTINUE_BRIDGE_TOOL, args: settle(dispatchId), expected: goalId, kind: "operation" },
        { tool: GOAL_CONTINUE_BRIDGE_TOOL, args: settle(settledDispatch), expected: goalId, kind: "operation" },
        { tool: GOAL_CONTINUE_BRIDGE_TOOL, args: settle(oldDispatch), expected: null, kind: "operation" },
        { tool: GOAL_CONTINUE_BRIDGE_TOOL, args: { action: "settle", dispatchId }, expected: null, kind: null }
    ];
    assert.equal(goalControlCorrelationId(original, "get_goal", { dispatchId: oldDispatch }), oldGoalId);
    assert.equal(goalControlCorrelationId({ revision: 5, goal: null }, "get_goal", {}), null);
    for (const { tool, args, expected, kind } of cases) {
        const admitted = goalControlCorrelationId(replacement, tool, args);
        const callKind = admitted === null ? null : goalControlCallKind(tool, args);
        assert.equal(admitted, expected, JSON.stringify({ tool, args }));
        assert.equal(callKind, admitted === null ? null : kind, JSON.stringify({ tool, args }));
        await recordToolCallSpan(tool, async () => ({ status: "error", errorType: "tool_error" }), undefined, {
            server: "workspace",
            sessionId: "native:chatgpt:1234567890abcdef12345678",
            goalId: admitted,
            goalCallKind: callKind
        });
    }
    // The span retains the incarnation captured before a replacement; no
    // result-time lookup can associate its delayed response with the new goal.
    const admittedBeforeReplacement = goalControlCorrelationId(original, "get_goal", { dispatchId: oldDispatch });
    await recordToolCallSpan(
        "get_goal",
        async () => {
            assert.equal(goalControlCorrelationId(replacement, "get_goal", { dispatchId: oldDispatch }), null);
            return { status: "ok" };
        },
        undefined,
        {
            server: "workspace",
            sessionId: "native:chatgpt:1234567890abcdef12345678",
            goalId: admittedBeforeReplacement,
            goalCallKind: goalControlCallKind("get_goal", { dispatchId: oldDispatch })
        }
    );
    const spans = getFinishedSpans();
    assert.equal(spans.length, cases.length + 1);
    assert.equal(spans.at(-1)?.attributes["autodev.goal.id"], oldGoalId);
    for (const [index, span] of spans.slice(0, cases.length).entries()) {
        assert.equal(span.attributes["autodev.goal.id"], cases[index]?.expected ?? undefined);
        assert.equal(span.attributes["autodev.goal.call.kind"], cases[index]?.expected ? cases[index]?.kind : undefined);
        assert.equal(span.attributes["autodev.session.id"], "native:chatgpt:1234567890abcdef12345678");
        const attributes = JSON.stringify(span.attributes);
        for (const privateValue of [oldDispatch, dispatchId, settledDispatch, token]) assert.ok(!attributes.includes(privateValue));
    }
});

test("MCP and Commands metrics record bounded counts, duration, active work, denials and cleanup without per-call identity dimensions", async () => {
    await shutdownTelemetryForTest();
    const metricReader = new CollectingMetricReader();
    setTestExporter(exporter);
    setTestMetricReader(metricReader);
    declareGatewayProducer();
    try {
        await recordToolCallSpan("read_text_file", async () => ({ status: "ok" }), undefined, {
            server: "filesystem",
            toolName: "read_text_file",
            role: "explorer",
            workspace: "owner/repository",
            sessionId: "019a-session_1",
            provider: "minimax",
            model: "MiniMax-M3",
            goalId: "7ff4f08e-1336-4fac-87a3-f09e84f203b6"
        });
        await recordToolCallSpan("write_file", async () => ({ status: "error", errorType: "permission_denied" }), undefined, {
            server: "filesystem",
            role: "worker",
            workspace: "/Users/someone/private-project",
            sessionId: "019a-session_2"
        });
        const mcpCollected = await metricReader.collect();
        const mcpMetrics = mcpCollected.resourceMetrics.scopeMetrics.flatMap((s) => s.metrics);
        const toolCalls = mcpMetrics.find((m) => m.descriptor.name === "autodev.mcp.tool_calls");
        const toolDuration = mcpMetrics.find((m) => m.descriptor.name === "autodev.mcp.tool_call.duration");
        assert.ok(toolCalls, "autodev.mcp.tool_calls recorded");
        assert.ok(toolDuration, "autodev.mcp.tool_call.duration recorded");
        assert.equal(toolCalls.dataPoints.length, 2);
        for (const point of [...toolCalls.dataPoints, ...toolDuration.dataPoints]) {
            assert.equal(Object.hasOwn(point.attributes, "gen_ai.tool.name"), false);
            assert.equal(Object.hasOwn(point.attributes, "autodev.mcp.tool.name"), false);
            assert.equal(Object.hasOwn(point.attributes, "autodev.agent.role"), false);
            assert.equal(Object.hasOwn(point.attributes, "autodev.workspace"), false);
            assert.equal(Object.hasOwn(point.attributes, "autodev.session.id"), false);
            assert.equal(Object.hasOwn(point.attributes, "autodev.goal.id"), false);
            assert.equal(Object.hasOwn(point.attributes, "gen_ai.provider.name"), false);
            assert.equal(Object.hasOwn(point.attributes, "gen_ai.request.model"), false);
            assert.doesNotMatch(JSON.stringify(point.attributes), /private-project/u);
        }
    } finally {
        await shutdownTelemetryForTest();
    }

    const commandReader = new CollectingMetricReader();
    configureCommandExecutionTelemetry("worker", "owner/repository");
    setTestExporter(exporter);
    setTestMetricReader(commandReader);
    try {
        await recordCommandExecutionSpan("test", "validation", async () => ({
            commandId: "test",
            status: "succeeded",
            exitCode: 0,
            durationMs: 25,
            stdout: "private-stdout",
            stderr: "",
            outputTruncated: false
        }));
        recordCommandDenial("test", "validation", "workspace_busy");
        recordCommandCleanupOutcome("test", "validation", "uncertain");

        const collected = await commandReader.collect();
        const commandMetrics = collected.resourceMetrics.scopeMetrics.flatMap((s) => s.metrics);
        const byName = new Map(commandMetrics.map((m) => [m.descriptor.name, m]));

        const executions = byName.get("autodev.command.executions");
        assert.ok(executions);
        assert.equal(executions.dataPoints[0]?.value, 1);
        assert.equal(executions.dataPoints[0]?.attributes["autodev.command.outcome"], "succeeded");

        const active = byName.get("autodev.command.active");
        assert.ok(active);
        assert.equal(active.dataPoints[0]?.value, 0);

        const denials = byName.get("autodev.command.denials");
        assert.ok(denials);
        assert.equal(denials.dataPoints[0]?.value, 1);
        assert.equal(denials.dataPoints[0]?.attributes["autodev.command.denial_reason"], "workspace_busy");

        const cleanups = byName.get("autodev.command.cleanups");
        assert.ok(cleanups);
        assert.equal(cleanups.dataPoints[0]?.value, 1);
        assert.equal(cleanups.dataPoints[0]?.attributes["autodev.command.cleanup_outcome"], "uncertain");
        assert.doesNotMatch(JSON.stringify(commandMetrics), /private-stdout/u);
    } finally {
        await shutdownTelemetryForTest();
        setTestExporter(exporter);
    }
});

test("producer resource preserves safe env attributes while keeping producer identity and dropping unsafe env context", async () => {
    const previousResourceAttributes = process.env.OTEL_RESOURCE_ATTRIBUTES;
    const previousServiceName = process.env.OTEL_SERVICE_NAME;
    const resourceExporter = new InMemorySpanExporter();
    process.env.OTEL_RESOURCE_ATTRIBUTES =
        "deployment.environment=staging,custom.label=one%2Ctwo,autodev.workspace=/Users/private/repo,autodev.agent.role=unknown";
    process.env.OTEL_SERVICE_NAME = "autodev-router";
    await shutdownTelemetryForTest();
    setTestExporter(resourceExporter);
    declareGatewayProducer();
    try {
        await recordToolCallSpan("read_text_file", async () => ({ status: "ok" }), undefined, {
            server: "filesystem",
            toolName: "read_text_file"
        });
        const [span] = resourceExporter.getFinishedSpans();
        assert.ok(span);
        assert.equal(span.resource.attributes["service.name"], "autodev-chatgpt-mcp");
        assert.equal(span.resource.attributes["deployment.environment"], "staging");
        assert.equal(span.resource.attributes["custom.label"], "one,two");
        assert.equal(Object.hasOwn(span.resource.attributes, "autodev.workspace"), false);
        assert.equal(Object.hasOwn(span.resource.attributes, "autodev.agent.role"), false);
    } finally {
        if (previousResourceAttributes === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
        else process.env.OTEL_RESOURCE_ATTRIBUTES = previousResourceAttributes;
        if (previousServiceName === undefined) delete process.env.OTEL_SERVICE_NAME;
        else process.env.OTEL_SERVICE_NAME = previousServiceName;
        await shutdownTelemetryForTest();
        setTestExporter(exporter);
        declareGatewayProducer();
    }
});
