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

test("a turn's logical request carries the model the session was allocated", () => {
    const spanExporter = new InMemorySpanExporter();
    setTelemetryExporter(spanExporter);
    resetTelemetryExporter();

    XACPX_TURN_OBSERVATION.emit({
        type: "turn_started",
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
        usage: { input: 10, output: 5, cacheRead: 0 }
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
});
