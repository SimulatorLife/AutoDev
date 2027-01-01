/**
The model a routed turn asked for.

A turn runs in a session the routing policy pinned to one provider and one
model. The requested model is therefore known at the producer: it is the
model the session was allocated, and the model the attempt asks the provider
for.

It used to be left off the logical request span, on the reasoning that the
role rather than a model selector chose the provider. The provider was
chosen by the role, but the model was still an allocation, and leaving it
off left the model dimension empty everywhere it is read: the model filter
offered no values and the requested-model breakdown counted nothing, while
the same model was published on the attempt.
*/

import assert from "node:assert/strict";
import test from "node:test";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";

import { getFinishedSpans, resetTelemetryExporter, setTelemetryExporter } from "../src/router/telemetry.ts";
import { XACPX_TURN_OBSERVATION } from "../src/xacpx/http.ts";

const MODEL = "gemini-4-neon-medium";

/**
The telemetry exporter is installed once for the file: the SDK's tracer
provider is initialized by the first span, and the exporter cannot be
replaced after that. Each case clears the recorded spans instead.
*/
const exporter = new InMemorySpanExporter();
setTelemetryExporter(exporter);

test("a turn's logical request carries the model the session was allocated", () => {
    resetTelemetryExporter();

    XACPX_TURN_OBSERVATION.emit({
        type: "turn_started",
        reasoningEffort: "high",
        turnId: "turn-requested-model",
        sessionId: "child-worker-00000001",
        parentSessionId: "local:orchestrator:00000000",
        provider: "antigravity-gemini",
        model: MODEL,
        role: "worker",
        cwd: "/tmp/repo",
        transport: "acp"
    });
    XACPX_TURN_OBSERVATION.emit({
        type: "turn_completed",
        turnId: "turn-requested-model",
        sessionId: "child-worker-00000001",
        parentSessionId: "local:orchestrator:00000000",
        provider: "antigravity-gemini",
        model: MODEL,
        role: "worker",
        cwd: "/tmp/repo",
        transport: "acp",
        stopReason: "end_turn",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        phases: null,
        servedModel: null
    });

    const spans = getFinishedSpans();
    const logical = spans.find((span) => span.name === "autodev.routed_request");
    assert.ok(logical, "the logical request span");
    assert.equal(logical.attributes["autodev.requested_model"], MODEL);
    // The served model is what the provider reports, and it is not inferred
    // from the request.
    assert.equal(logical.attributes["gen_ai.response.model"], undefined);

    const attempt = spans.find((span) => span.name === "gen_ai.client_operation");
    assert.ok(attempt, "the provider attempt span");
    assert.equal(attempt.attributes["gen_ai.request.model"], MODEL);
    assert.equal(attempt.attributes["autodev.requested_model"], MODEL);
    assert.equal(attempt.attributes["autodev.requested_reasoning_effort"], "high");
    // A provider that confirmed no model leaves the served model unobserved
    // rather than inferred from the requested one.
    assert.equal(attempt.attributes["gen_ai.response.model"], undefined);
});

test("an attempt publishes the model the provider confirmed, not the one requested", () => {
    resetTelemetryExporter();

    XACPX_TURN_OBSERVATION.emit({
        type: "turn_started",
        reasoningEffort: null,
        turnId: "turn-served-model",
        sessionId: "child-worker-00000002",
        parentSessionId: "local:orchestrator:00000000",
        provider: "antigravity-gemini",
        model: MODEL,
        role: "worker",
        cwd: "/tmp/repo",
        transport: "acp"
    });
    XACPX_TURN_OBSERVATION.emit({
        type: "turn_completed",
        turnId: "turn-served-model",
        sessionId: "child-worker-00000002",
        parentSessionId: "local:orchestrator:00000000",
        provider: "antigravity-gemini",
        model: MODEL,
        role: "worker",
        cwd: "/tmp/repo",
        transport: "acp",
        stopReason: "end_turn",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        phases: null,
        // The provider confirmed its own model identity, which is not
        // always the id the Router allocated.
        servedModel: "gemini-4-neon"
    });

    const spans = getFinishedSpans();
    const attempt = spans.find((span) => span.name === "gen_ai.client_operation");
    assert.ok(attempt, "the provider attempt span");
    assert.equal(attempt.attributes["gen_ai.response.model"], "gemini-4-neon");
    assert.equal(attempt.attributes["gen_ai.request.model"], MODEL);

    // The logical request carries the requested model only: it is the route
    // that was asked for, and it never claims what the provider served.
    const logical = spans.find((span) => span.name === "autodev.routed_request");
    assert.ok(logical, "the logical request span");
    assert.equal(logical.attributes["gen_ai.response.model"], undefined);
});
