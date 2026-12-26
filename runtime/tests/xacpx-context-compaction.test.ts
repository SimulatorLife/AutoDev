/**
The context compactions an ACP agent reports.

A compaction is the agent's own work on its own context. ACP v1 defines the
contract: the client advertises the `session.compaction` capability, and the
agent then reports every compaction it runs -- as an upsert keyed by an id it
owns, carrying the compaction's lifecycle status, and optionally a summary
delivered in chunks.

The Runtime routes the turn; the agent owns the context. A compaction is
therefore an observation and not a routed request, and the Runtime publishes
it on a span of its own: counted as a routed request it would inflate the very
total it happened inside of.

These cases cover the three things that have to be true for the Usage
surface's compaction panels to answer with a real count: the client asks for
the capability, the agent's report is collected exactly once, and the report
reaches the telemetry as a compaction span.
*/

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";

import type { AcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import {
    flushTelemetryMetrics,
    getFinishedSpans,
    METRIC_CONTEXT_COMPACTIONS,
    recordContextCompaction,
    resetTelemetryExporter,
    setTelemetryExporter,
    setTelemetryMetricExporterForTest
} from "../src/router/telemetry.ts";
import { workspaceTelemetryKey } from "../src/telemetry/otel-resource-context.ts";
import { AcpCompactionCollector, type AcpCompactionUpdate } from "../src/xacpx/compaction.ts";
import { XACPX_TURN_OBSERVATION } from "../src/xacpx/http.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const UNAVAILABLE_WORKSPACE_CATALOG = { status: "unavailable" as const, workspaces: [], revision: null };

/**
A routing policy that knows which models the scripted providers offer, so the
turn is allocated without a live provider discovery.
*/
function seededRoutingPolicy(): RoutingPolicy {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
        environment: process.env
    });
    for (const [provider, model] of [
        ["claude", "sonnet"],
        ["codex", "gpt-6-luna"]
    ] as const) {
        policy.setDiscoveredProviderModels(provider, [{ id: model, displayName: model, routeability: { status: "supported" } }], {
            status: "observed"
        });
    }
    return policy;
}

/**
The telemetry exporter is installed once for the file: the SDK's tracer
provider is initialized by the first span, and the exporter cannot be
replaced after that. Each case clears the recorded spans instead.
*/
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
setTelemetryMetricExporterForTest(metricExporter);
const exporter = new InMemorySpanExporter();
setTelemetryExporter(exporter);

function compactionUpdate(update: Record<string, unknown>): AcpCompactionUpdate {
    return update as unknown as AcpCompactionUpdate;
}

interface ContextCompactionMetricPoint {
    readonly attributes: Readonly<Record<string, unknown>>;
    readonly value: number;
}

async function contextCompactionMetricPoints(): Promise<ContextCompactionMetricPoint[]> {
    await flushTelemetryMetrics();
    const points = metricExporter
        .getMetrics()
        .flatMap((resource) => resource.scopeMetrics)
        .flatMap((scope) => scope.metrics)
        .filter((metric) => metric.descriptor.name === METRIC_CONTEXT_COMPACTIONS)
        .flatMap((metric) => metric.dataPoints as unknown as readonly ContextCompactionMetricPoint[]);
    metricExporter.reset();
    return points;
}

test("a compaction is collected once, when the agent says how it ended", () => {
    const collector = new AcpCompactionCollector(() => 1000);
    assert.equal(
        collector.observe(compactionUpdate({ sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "in_progress" })),
        null,
        "a compaction that has not ended is not a compaction yet"
    );
    const observation = collector.observe(compactionUpdate({ sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "completed" }));
    assert.ok(observation);
    assert.equal(observation.compactionId, "cmp-1");
    assert.equal(observation.status, "completed");
    assert.equal(observation.startedAtMs, 1000);
    assert.equal(observation.endedAtMs, 1000);
    assert.equal(
        collector.observe(compactionUpdate({ sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "completed" })),
        null,
        "the same compaction is never collected twice"
    );
});

test("the summary is measured, and the agent's own words are not carried", () => {
    const collector = new AcpCompactionCollector(() => 1000);
    collector.observe(
        compactionUpdate({
            sessionUpdate: "compaction_summary_chunk",
            compactionId: "cmp-2",
            content: { type: "text", text: "the earlier conversation" }
        })
    );
    const observation = collector.observe(
        compactionUpdate({
            sessionUpdate: "compaction_update",
            compactionId: "cmp-2",
            status: "completed",
            summary: [{ type: "text", text: "the earlier conversation" }]
        })
    );
    assert.ok(observation);
    assert.equal(observation.summaryChars, "the earlier conversation".length);
    assert.equal(JSON.stringify(observation).includes("earlier conversation"), false);
});

test("a summary the agent clears is not counted as one", () => {
    const collector = new AcpCompactionCollector(() => 1000);
    collector.observe(
        compactionUpdate({
            sessionUpdate: "compaction_update",
            compactionId: "cmp-3",
            status: "in_progress",
            summary: [{ type: "text", text: "a summary" }]
        })
    );
    const observation = collector.observe(
        compactionUpdate({ sessionUpdate: "compaction_update", compactionId: "cmp-3", status: "completed", summary: [] })
    );
    assert.ok(observation);
    assert.equal(observation.summaryChars, null);
});

test("a compaction the agent never finished is not published as a compaction", () => {
    const collector = new AcpCompactionCollector(() => 1000);
    assert.equal(collector.observe(compactionUpdate({ sessionUpdate: "compaction_update", compactionId: "cmp-4", status: "in_progress" })), null);
});

test("failed and cancelled reports do not increment the completed-compaction counter", async () => {
    const before = (await contextCompactionMetricPoints()).reduce((total, point) => total + point.value, 0);
    for (const status of ["failed", "cancelled"] as const) {
        recordContextCompaction({
            provider: "claude",
            requestedModel: "sonnet",
            role: "worker",
            workspace: { key: "acme/compaction-fixture" },
            sessionId: "child-worker-failed-compaction",
            compactionId: `cmp-${status}`,
            status,
            startedAtMs: 1000,
            endedAtMs: 1200,
            summaryChars: null
        });
    }
    const after = (await contextCompactionMetricPoints()).reduce((total, point) => total + point.value, 0);
    assert.equal(after, before);
});

/**
An agent that reports the compactions it is given, and remembers the
capabilities the client advertised.
*/
function compactingAgent(
    launch: AcpProviderLaunchSpec,
    options: {
        readonly onInitialize: (parameters: unknown) => void;
        readonly notifications: readonly Record<string, unknown>[];
    }
): AgentApp {
    const config = acpAdapterSessionConfig(launch);
    return new AgentApp({ name: "compacting-agent" })
        .onRequest(AGENT_METHODS.initialize, async ({ params }) => {
            options.onInitialize(params);
            return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: false } };
        })
        .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId: "acp-compacting-agent", configOptions: config.options() }))
        .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
        .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
            for (const update of options.notifications) {
                await client.notify("session/update", { sessionId: params.sessionId, update });
            }
            return { stopReason: "end_turn" };
        })
        .onRequest(AGENT_METHODS.session_close, async () => ({}));
}

async function withIsolatedAdmissionHome(run: () => Promise<void>): Promise<void> {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-compaction-home-"));
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    ensureLocalAdmission(codexHome);
    try {
        await run();
    } finally {
        if (previousCodexHome === undefined) {
            delete process.env.CODEX_HOME;
        } else {
            process.env.CODEX_HOME = previousCodexHome;
        }
        rmSync(codexHome, { recursive: true, force: true });
    }
}

test("the client asks for the compaction capability, so the agent reports its compactions", async () => {
    resetTelemetryExporter();
    let initializeParameters: unknown = null;
    await withIsolatedAdmissionHome(async () => {
        const manager = new XacpxSessionManager({
            policy: seededRoutingPolicy(),
            eventSink: XACPX_TURN_OBSERVATION,
            acpTransportFactory: (launch) => ({
                target: compactingAgent(launch, {
                    onInitialize: (parameters) => {
                        initializeParameters = parameters;
                    },
                    notifications: []
                })
            })
        });
        try {
            await manager.executeTurn({
                sessionId: "child-worker-compaction-capability",
                role: "worker",
                cwd: REPO_ROOT,
                systemPrompt: "Worker",
                promptOrTask: "do the work"
            });
        } finally {
            await manager.closeAllSessions();
        }
    });

    assert.ok(typeof initializeParameters === "object" && initializeParameters !== null, "the agent is initialized with the client's capabilities");
    const capabilities = (initializeParameters as { readonly clientCapabilities?: unknown }).clientCapabilities;
    assert.ok(typeof capabilities === "object" && capabilities !== null);
    const session = (capabilities as { readonly session?: unknown }).session;
    assert.ok(typeof session === "object" && session !== null, "the client advertises a session capability");
    assert.ok(
        Object.hasOwn(session as object, "compaction"),
        "the client advertises the compaction capability, which is what makes an agent report its compactions"
    );
});

test("the compaction the agent reported reaches its span and bounded counter exactly once", async () => {
    resetTelemetryExporter();
    const before = (await contextCompactionMetricPoints()).reduce((total, point) => total + point.value, 0);
    await withIsolatedAdmissionHome(async () => {
        const manager = new XacpxSessionManager({
            policy: seededRoutingPolicy(),
            eventSink: XACPX_TURN_OBSERVATION,
            acpTransportFactory: (launch) => ({
                target: compactingAgent(launch, {
                    onInitialize: () => undefined,
                    notifications: [
                        {
                            sessionUpdate: "compaction_update",
                            compactionId: "cmp-turn-1",
                            status: "in_progress"
                        },
                        {
                            sessionUpdate: "compaction_summary_chunk",
                            compactionId: "cmp-turn-1",
                            content: { type: "text", text: "the earlier conversation" }
                        },
                        {
                            sessionUpdate: "compaction_update",
                            compactionId: "cmp-turn-1",
                            status: "completed"
                        }
                    ]
                })
            })
        });
        try {
            await manager.executeTurn({
                sessionId: "child-worker-compaction-turn",
                role: "worker",
                cwd: REPO_ROOT,
                systemPrompt: "Worker",
                promptOrTask: "do the work"
            });
        } finally {
            await manager.closeAllSessions();
        }
    });

    const spans = getFinishedSpans();
    const compactions = spans.filter((span) => span.name === "autodev.context_compaction");
    assert.equal(compactions.length, 1, "the compaction the agent reported is published once");
    const compaction = compactions[0];
    assert.ok(compaction);
    assert.equal(compaction.attributes["autodev.compaction.status"], "completed");
    assert.equal(compaction.attributes["autodev.compaction.id"], "cmp-turn-1");
    assert.equal(compaction.attributes["autodev.agent.role"], "worker");
    assert.equal(compaction.attributes["autodev.workspace"], workspaceTelemetryKey(REPO_ROOT, { workspaceCatalog: UNAVAILABLE_WORKSPACE_CATALOG }));
    assert.equal(compaction.attributes["autodev.session.id"], "child-worker-compaction-turn");
    assert.equal(compaction.attributes["autodev.compaction.summary_chars"], "the earlier conversation".length);

    const metricPoints = await contextCompactionMetricPoints();
    assert.equal(metricPoints.length, 1, "one completed compaction creates one metric series");
    const metricPoint = metricPoints[0];
    assert.ok(metricPoint);
    assert.equal(metricPoint.value - before, 1, "only the completed agent report increments the counter");
    const requestedModel = compaction.attributes["autodev.requested_model"];
    const provider = compaction.attributes["autodev.compaction.provider"];
    assert.equal(typeof requestedModel, "string");
    assert.equal(typeof provider, "string");
    assert.deepEqual(metricPoint.attributes, {
        "autodev.workspace": compaction.attributes["autodev.workspace"],
        "autodev.agent.role": "worker",
        "autodev.requested_model": requestedModel,
        "autodev.compaction.provider": provider
    });
    assert.equal(Object.hasOwn(metricPoint.attributes, "autodev.session.id"), false);
    assert.equal(Object.hasOwn(metricPoint.attributes, "autodev.compaction.id"), false);

    // A compaction is not a request the Runtime routed: it never becomes a
    // logical request, so the request count stays the count of requests.
    const logical = spans.filter((span) => span.name === "autodev.routed_request");
    assert.equal(logical.length, 1, "the turn is one logical request, and the compaction is not another one");
    assert.equal(logical[0]?.attributes["autodev.request_kind"], undefined);
});

test("a turn whose agent reports no compaction publishes no compaction", async () => {
    resetTelemetryExporter();
    await withIsolatedAdmissionHome(async () => {
        const manager = new XacpxSessionManager({
            policy: seededRoutingPolicy(),
            eventSink: XACPX_TURN_OBSERVATION,
            acpTransportFactory: (launch) => ({
                target: compactingAgent(launch, { onInitialize: () => undefined, notifications: [] })
            })
        });
        try {
            await manager.executeTurn({
                sessionId: "child-worker-compaction-none",
                role: "worker",
                cwd: REPO_ROOT,
                systemPrompt: "Worker",
                promptOrTask: "do the work"
            });
        } finally {
            await manager.closeAllSessions();
        }
    });

    assert.equal(getFinishedSpans().filter((span) => span.name === "autodev.context_compaction").length, 0);
});
