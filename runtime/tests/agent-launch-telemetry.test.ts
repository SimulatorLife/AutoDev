import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";

import type { AcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { COOLDOWNS } from "../src/router/cooldown/index.ts";
import {
    flushTelemetryMetrics,
    METRIC_AGENT_LAUNCHES,
    recordXacpxStartupAttempt,
    setTelemetryExporter,
    setTelemetryMetricExporterForTest
} from "../src/router/telemetry.ts";
import { AcpSessionCleanupFailure } from "../src/xacpx/acp-errors.ts";
import { ExecutorCleanupFailure, ExecutorStartFailure } from "../src/xacpx/executor-supervisor.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";
import { createSeededRoutingPolicy } from "./support/xacpx-ipc.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
setTelemetryMetricExporterForTest(metricExporter);
const spanExporter = new InMemorySpanExporter();
setTelemetryExporter(spanExporter);

/**
The cumulative launch counter, keyed `kind stage [reason]`. Counters keep
every earlier test's points, so each test compares a before and after.
*/
async function launchCounts(): Promise<Map<string, number>> {
    await flushTelemetryMetrics();
    const counts = new Map<string, number>();
    const points = metricExporter
        .getMetrics()
        .flatMap((resource) => resource.scopeMetrics)
        .flatMap((scope) => scope.metrics)
        .filter((metric) => metric.descriptor.name === METRIC_AGENT_LAUNCHES)
        .flatMap(
            (metric) =>
                metric.dataPoints as unknown as readonly {
                    readonly attributes: Readonly<Record<string, unknown>>;
                    readonly value: number;
                }[]
        );
    for (const { attributes, value } of points) {
        const key = [attributes["autodev.launch.kind"], attributes["autodev.launch.stage"], attributes["autodev.launch.reason"]]
            .filter(Boolean)
            .join(" ");
        counts.set(key, (counts.get(key) ?? 0) + value);
    }
    metricExporter.reset();
    return counts;
}

async function launchStagesDuring(body: () => Promise<void>): Promise<Record<string, number>> {
    const before = await launchCounts();
    await body();
    const after = await launchCounts();
    const added: Record<string, number> = {};
    for (const [key, value] of after) {
        const delta = value - (before.get(key) ?? 0);
        if (delta) added[key] = delta;
    }
    return added;
}

function answeringAgent(launch: AcpProviderLaunchSpec): AgentApp {
    const config = acpAdapterSessionConfig(launch);
    return new AgentApp({ name: "answering-agent" })
        .onRequest(AGENT_METHODS.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: { loadSession: false }
        }))
        .onRequest(AGENT_METHODS.session_new, async () => ({
            sessionId: "acp-answering-agent",
            configOptions: config.options()
        }))
        .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
        .onRequest(AGENT_METHODS.session_prompt, async () => ({
            stopReason: "end_turn"
        }))
        .onRequest(AGENT_METHODS.session_close, async () => ({}));
}

const turn = (sessionId: string, extra: object = {}) => ({
    sessionId,
    role: "worker",
    cwd: REPO_ROOT,
    systemPrompt: "Worker prompt",
    promptOrTask: "do the work",
    ...extra
});

async function withIsolatedAdmissionHome(run: () => Promise<void>): Promise<void> {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-launch-home-"));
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

test("a root launch reaches each stage once, and a follow-up turn on its live executor is not another launch", async () => {
    await withIsolatedAdmissionHome(async () => {
        const manager = new XacpxSessionManager({
            policy: createSeededRoutingPolicy(),
            acpTransportFactory: (launch) => ({ target: answeringAgent(launch) })
        });
        try {
            const stages = await launchStagesDuring(async () => {
                await manager.executeTurn(turn("launch-root"));
                await manager.promptSession("launch-root", "and again");
            });
            assert.deepEqual(stages, {
                "root attempted": 1,
                "root admitted": 1,
                "root started": 1,
                "root succeeded": 1
            });
        } finally {
            await manager.closeAllSessions();
        }
    });
});

test("a child whose executor never starts is admitted and failed before start, with no work outcome", async () => {
    await withIsolatedAdmissionHome(async () => {
        const manager = new XacpxSessionManager({
            policy: createSeededRoutingPolicy(),
            acpTransportFactory: () => {
                throw new Error("ACP executor is not installed.");
            }
        });
        const stages = await launchStagesDuring(async () => {
            await assert.rejects(manager.executeTurn(turn("launch-child", { parentSessionId: "launch-coordinator" })), /not installed/u);
        });
        assert.deepEqual(stages, {
            "child attempted": 1,
            "child admitted": 1,
            "child failed_before_start": 1
        });
        const attempts = spanExporter
            .getFinishedSpans()
            .filter((span) => span.name === "autodev.xacpx.startup_attempt" && span.attributes["autodev.session.id"] === "launch-child");
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0]!.attributes["autodev.xacpx.startup.stage"], "transport");
        assert.equal(attempts[0]!.attributes["autodev.xacpx.startup.cleanup"], "unverified");
        assert.equal(attempts[0]!.attributes["autodev.xacpx.startup.failure_class"], "unknown");
        assert.equal(attempts[0]!.attributes["autodev.xacpx.startup.fallback"], "not_eligible");
    });
});

for (const settled of [true, false]) {
    test(`transport startup diagnostics distinguish ${settled ? "settled rejection" : "failed cleanup"}`, async () => {
        await withIsolatedAdmissionHome(async () => {
            const policy = createSeededRoutingPolicy({});
            for (const provider of policy.providerIds()) {
                policy.setProviderAssignment(provider, "subagent", {
                    priority: provider === "codex" ? 1 : provider === "claude" ? 2 : "disabled",
                    model: null
                });
            }
            COOLDOWNS.clear("codex");
            COOLDOWNS.clear("claude");
            const launches: { provider: string; model: string }[] = [];
            const sessionId = settled ? "transport-settled" : "transport-cleanup-failed";
            const manager = new XacpxSessionManager({
                policy,
                acpTransportFactory: (launch) => {
                    launches.push({ provider: launch.provider, model: launch.model });
                    if (launch.provider === "codex") {
                        if (settled) throw new ExecutorStartFailure("private provider diagnostic");
                        throw new AcpSessionCleanupFailure(new ExecutorCleanupFailure("supervisor_exit_unknown"));
                    }
                    return { target: answeringAgent(launch) };
                }
            });
            try {
                if (settled) {
                    const result = await manager.executeTurn(turn(sessionId));
                    assert.equal(result.session.provider, "claude");
                } else {
                    await assert.rejects(manager.executeTurn(turn(sessionId)), AcpSessionCleanupFailure);
                }
                assert.deepEqual(
                    launches.map((launch) => launch.provider),
                    settled ? ["codex", "claude"] : ["codex"]
                );
                const attempts = spanExporter
                    .getFinishedSpans()
                    .filter((span) => span.name === "autodev.xacpx.startup_attempt" && span.attributes["autodev.session.id"] === sessionId);
                assert.equal(attempts.length, 1);
                const attributes = attempts[0]!.attributes;
                assert.equal(attributes["gen_ai.provider.name"], launches[0]!.provider);
                assert.equal(attributes["gen_ai.request.model"], launches[0]!.model);
                assert.equal(attributes["autodev.xacpx.startup.stage"], "transport");
                assert.equal(attributes["autodev.xacpx.startup.failure_class"], settled ? "unavailable" : "cleanup_failed");
                assert.equal(attributes["autodev.xacpx.startup.cleanup"], settled ? "verified" : "failed");
                assert.equal(attributes["autodev.xacpx.startup.fallback"], settled ? "eligible" : "not_eligible");
                assert.equal(JSON.stringify(attributes).includes("private provider diagnostic"), false);
            } finally {
                await manager.closeAllSessions();
                COOLDOWNS.clear("codex");
                COOLDOWNS.clear("claude");
            }
        });
    });
}

test("a launch the session manager cannot dispatch is rejected", async () => {
    const manager = new XacpxSessionManager();
    const stages = await launchStagesDuring(async () => {
        await assert.rejects(manager.executeTurn(turn("launch-unknown-role", { role: "no-such-role" })), /Unknown agent role/u);
    });
    assert.deepEqual(stages, {
        "root attempted": 1,
        "root rejected dispatch_refused": 1
    });
});

test("a delegation the orchestration IPC refuses is a rejected child launch with its category", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-launch-ipc-"));
    const socketPath = path.join(root, "orchestration.sock");
    const handle = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager: new XacpxSessionManager(),
        authorizedWorkspaceRoot: REPO_ROOT,
        repositoryRoot: REPO_ROOT
    });
    try {
        const stages = await launchStagesDuring(async () => {
            const socket = createConnection(socketPath);
            await once(socket, "connect");
            socket.write(
                `${JSON.stringify({
                    id: "refused",
                    method: "delegate.request",
                    params: {
                        sourceHandle: "launch-coordinator",
                        targetAgent: "no-such-role",
                        task: "do the work"
                    }
                })}\n`
            );
            const [chunk] = (await once(socket, "data")) as [Buffer];
            socket.end();
            const response = JSON.parse(chunk.toString("utf8")) as {
                readonly ok: boolean;
            };
            assert.equal(response.ok, false);
        });
        assert.deepEqual(stages, {
            "child attempted": 1,
            "child rejected invalid_role": 1
        });
    } finally {
        await handle.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("XACPX startup diagnostics retain safe attempt facts and bound failure classes", () => {
    recordXacpxStartupAttempt({
        provider: "antigravity",
        model: "gemini-4-neon-medium",
        sessionId: "child-worker-8861c4bb",
        stage: "session_new",
        failureClass: "private provider diagnostic",
        cleanup: "verified",
        fallback: "eligible"
    });

    const span = spanExporter.getFinishedSpans().at(-1);
    assert.ok(span);
    assert.equal(span.name, "autodev.xacpx.startup_attempt");
    assert.equal(span.attributes["gen_ai.provider.name"], "antigravity");
    assert.equal(span.attributes["gen_ai.request.model"], "gemini-4-neon-medium");
    assert.equal(span.attributes["autodev.xacpx.startup.stage"], "session_new");
    assert.equal(span.attributes["autodev.session.id"], "child-worker-8861c4bb");
    assert.equal(span.attributes["autodev.xacpx.startup.failure_class"], "unknown");
    assert.equal(span.attributes["autodev.xacpx.startup.cleanup"], "verified");
    assert.equal(span.attributes["autodev.xacpx.startup.fallback"], "eligible");
    assert.equal(JSON.stringify(span.attributes).includes("private provider diagnostic"), false);
});

test("a configuration-stage rejection names the setting the adapter would not apply", async (t) => {
    // Neither adapter lists the allocated model. Codex's list is closed;
    // Claude's is not, so its adapter is asked for the exact id and refuses it.
    for (const { provider, reason } of [
        { provider: "codex", reason: "model_not_offered" },
        { provider: "claude", reason: "model_request_rejected" }
    ]) {
        await t.test(provider, async () => {
            await withIsolatedAdmissionHome(async () => {
                const sessionId = `launch-config-child-${provider}`;
                const policy = createSeededRoutingPolicy();
                for (const candidate of policy.providerIds()) {
                    policy.setProviderAssignment(candidate, "subagent", { priority: candidate === provider ? 1 : "disabled", model: null });
                }
                COOLDOWNS.clear(provider);
                const manager = new XacpxSessionManager({
                    policy,
                    acpTransportFactory: () => ({
                        target: new AgentApp({ name: "model-less-agent" })
                            .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION }))
                            .onRequest(AGENT_METHODS.session_new, async () => ({
                                sessionId: "acp-model-less",
                                configOptions: [
                                    {
                                        id: "model",
                                        name: "Model",
                                        category: "model",
                                        type: "select" as const,
                                        currentValue: "some-other-model",
                                        options: [{ value: "some-other-model", name: "Other" }]
                                    }
                                ]
                            }))
                            .onRequest(AGENT_METHODS.session_set_config_option, async () => {
                                throw RequestError.invalidParams(undefined, "Invalid value for config option model");
                            })
                            .onRequest(AGENT_METHODS.session_close, async () => ({})),
                        close: async () => {}
                    })
                });
                try {
                    await assert.rejects(manager.executeTurn(turn(sessionId, { parentSessionId: "launch-coordinator" })));
                } finally {
                    await manager.closeAllSessions();
                    COOLDOWNS.clear(provider);
                }
                const attempts = spanExporter
                    .getFinishedSpans()
                    .filter((span) => span.name === "autodev.xacpx.startup_attempt" && span.attributes["autodev.session.id"] === sessionId);
                assert.ok(attempts.length > 0);
                assert.partialDeepStrictEqual(attempts[0]!.attributes, {
                    "autodev.xacpx.startup.stage": "configuration",
                    "autodev.xacpx.startup.failure_class": "invalid_model",
                    "autodev.xacpx.startup.configuration_reason": reason,
                    "autodev.xacpx.startup.cleanup": "verified",
                    "autodev.xacpx.startup.fallback": "eligible"
                });
            });
        });
    }
});
