/**
The token usage an ACP agent reported, as the Usage surface reads it.

An ACP agent reports its prompt as a partition: the uncached input, the
cache reads and the cache writes are separate counts, and the total it
reports is the sum of the token types it counted. The Runtime publishes
the prompt's total as the input tokens and the cache reads as the cached
subset of them.

It used to publish the agent's uncached input as the input tokens. On
Anthropic's accounting that number is the remainder the provider did not
serve from its cache -- two tokens on a turn whose prompt was forty
thousand -- and the cache reads, which are larger than that remainder,
failed the "a cache read is a subset of the input" rule and were dropped
with them. The Usage surface therefore read a two-token prompt and no
cache read at all for turns that had in fact spent tens of thousands of
tokens.
*/

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION, type SessionUpdate, type StopReason } from "@agentclientprotocol/sdk";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { identifyProject } from "@simulatorlife/autodev-data/workspaces";

import type { AcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { getFinishedSpans, resetTelemetryExporter, setTelemetryExporter } from "../src/router/telemetry.ts";
import { XACPX_TURN_OBSERVATION } from "../src/xacpx/http.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

/**
A routing policy that knows which models the scripted provider offers, so the
turn is allocated without a live provider discovery.
*/
function seededRoutingPolicy(): RoutingPolicy {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, {
        environment: process.env
    });
    policy.setDiscoveredProviderModels("claude", [{ id: "sonnet", displayName: "sonnet", routeability: { status: "supported" } }], {
        status: "observed"
    });
    return policy;
}

/**
The telemetry exporter is installed once for the file: the SDK's tracer
provider is initialized by the first span, and the exporter cannot be
replaced after that. Each case clears the recorded spans instead.
*/
const exporter = new InMemorySpanExporter();
setTelemetryExporter(exporter);

/**
An agent that reports the usage its turn consumed, in the shape the ACP
protocol defines.
*/
function usageReportingAgent(launch: AcpProviderLaunchSpec, usage: unknown, toolUpdates: readonly SessionUpdate[], stopReason: StopReason): AgentApp {
    const config = acpAdapterSessionConfig(launch);
    return new AgentApp({ name: "usage-reporting-agent" })
        .onRequest(AGENT_METHODS.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: { loadSession: false }
        }))
        .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId: "acp-usage-agent", configOptions: config.options() }))
        .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
        .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
            await Promise.all(toolUpdates.map((update) => client.notify("session/update", { sessionId: params.sessionId, update })));
            await client.notify("session/update", {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "done" }
                }
            });
            return usage === null ? { stopReason } : { stopReason, usage };
        })
        .onRequest(AGENT_METHODS.session_close, async () => ({}));
}

async function withIsolatedAdmissionHome(run: () => Promise<void>): Promise<void> {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-usage-home-"));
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

async function attemptSpanOf(
    usage: unknown,
    cwd: string = REPO_ROOT,
    toolUpdates: readonly SessionUpdate[] = [],
    stopReason: StopReason = "end_turn"
): Promise<{
    readonly input: unknown;
    readonly output: unknown;
    readonly cacheRead: unknown;
    readonly cacheWrite: unknown;
    readonly workspace: unknown;
    readonly logicalWorkspace: unknown;
    readonly attributes: Readonly<Record<string, unknown>>;
}> {
    resetTelemetryExporter();
    await withIsolatedAdmissionHome(async () => {
        const manager = new XacpxSessionManager({
            policy: seededRoutingPolicy(),
            eventSink: XACPX_TURN_OBSERVATION,
            acpTransportFactory: (launch) => ({ target: usageReportingAgent(launch, usage, toolUpdates, stopReason) })
        });
        try {
            const turn = manager.executeTurn({
                sessionId: "child-worker-token-usage",
                role: "worker",
                cwd,
                systemPrompt: "Worker",
                promptOrTask: "do the work"
            });
            await (stopReason === "end_turn" ? turn : assert.rejects(turn));
        } finally {
            await manager.closeAllSessions();
        }
    });
    const spans = getFinishedSpans();
    const attempt = spans.find((span) => span.name === "gen_ai.client_operation");
    const logical = spans.find((span) => span.name === "autodev.routed_request");
    assert.ok(attempt, "the provider attempt span");
    assert.ok(logical, "the logical request span");
    return {
        input: attempt.attributes["gen_ai.usage.input_tokens"],
        output: attempt.attributes["gen_ai.usage.output_tokens"],
        cacheRead: attempt.attributes["gen_ai.usage.cache_read.input_tokens"],
        cacheWrite: attempt.attributes["gen_ai.usage.cache_creation.input_tokens"],
        workspace: attempt.attributes["autodev.workspace"],
        logicalWorkspace: logical.attributes["autodev.workspace"],
        attributes: attempt.attributes
    };
}

test("a prompt reported as a partition is published as the prompt's total, with its cache reads", async () => {
    // What the Claude and Codex adapters report: the uncached remainder, the
    // cache the provider served from, the cache it wrote, and the total.
    const published = await attemptSpanOf({
        inputTokens: 2,
        outputTokens: 6,
        cachedReadTokens: 41_503,
        cachedWriteTokens: 21_555,
        totalTokens: 63_066
    });

    assert.equal(published.input, 63_060, "the input tokens are the whole prompt, not the uncached remainder");
    assert.equal(published.output, 6);
    assert.equal(published.cacheRead, 41_503, "the cache read is published as the cached share of the prompt");
    assert.equal(published.cacheWrite, 21_555, "the cache write is published as the part of the prompt it wrote");
});

test("a prompt reported with the cache inside its input keeps that input", async () => {
    const published = await attemptSpanOf({
        inputTokens: 120,
        outputTokens: 30,
        cachedReadTokens: 80,
        totalTokens: 150
    });

    assert.equal(published.input, 120);
    assert.equal(published.output, 30);
    assert.equal(published.cacheRead, 80);
});

test("a turn whose agent reported no usage publishes no token counts", async () => {
    const published = await attemptSpanOf(null);

    assert.equal(published.input, undefined, "an unreported count is not a zero");
    assert.equal(published.output, undefined);
    assert.equal(published.cacheRead, undefined);
    assert.equal(published.cacheWrite, undefined);
});

test("an agent that fills its usage with zeros has measured nothing", async () => {
    // What MiniMax Code reports for a hosted model API that streamed no usage.
    const unmeasured = await attemptSpanOf({ inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, totalTokens: 0 });

    assert.equal(unmeasured.input, undefined, "a submitted prompt is never zero tokens");
    assert.equal(unmeasured.output, undefined);
    assert.equal(unmeasured.cacheRead, undefined);

    const outputOnly = await attemptSpanOf({ inputTokens: 0, outputTokens: 12, totalTokens: 12 });
    assert.equal(outputOnly.input, undefined);
    assert.equal(outputOnly.output, 12, "a count the agent did measure is kept");

    const emptyReply = await attemptSpanOf({ inputTokens: 40, outputTokens: 0, totalTokens: 40 });
    assert.equal(emptyReply.input, 40);
    assert.equal(emptyReply.output, 0, "an empty reply to a measured prompt is a real zero");
});

for (const stopReason of ["max_tokens", "max_turn_requests", "refusal", "cancelled"] as const) {
    test(`a turn that ended with ${stopReason} still publishes the tokens its agent reported`, async () => {
        const usage = { inputTokens: 10, outputTokens: 4, cachedReadTokens: 90, totalTokens: 104 };
        const published = await attemptSpanOf(usage, REPO_ROOT, [], stopReason);

        assert.equal(published.attributes["gen_ai.error.type"] ?? published.attributes["error.type"], "turn_failed");
        assert.equal(published.input, 100);
        assert.equal(published.output, 4);
        assert.equal(published.cacheRead, 90);

        const unreported = await attemptSpanOf(null, REPO_ROOT, [], stopReason);
        assert.equal(unreported.input, undefined, "a failed turn that reported nothing stays unmeasured");
        assert.equal(unreported.output, undefined);
    });
}

test("XACPX request and attempt spans use the canonical repository identity", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "autodev-xacpx-workspace-"));
    try {
        execFileSync("git", ["-C", workspace, "init", "--quiet"]);
        execFileSync("git", ["-C", workspace, "remote", "add", "origin", "https://github.com/acme/xacpx-fixture.git"]);
        const cwd = path.join(workspace, "nested");
        mkdirSync(cwd);

        const published = await attemptSpanOf(null, cwd);
        const projectId = identifyProject(cwd).projectId;

        assert.equal(published.workspace, projectId);
        assert.equal(published.logicalWorkspace, projectId);
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
});

test("ACP tool notifications publish bounded provider tool activity without claiming MCP calls", async () => {
    const published = await attemptSpanOf(null, REPO_ROOT, [
        { sessionUpdate: "tool_call", toolCallId: "private-tool-1", title: "PRIVATE TOOL TITLE", kind: "read", status: "pending" },
        { sessionUpdate: "tool_call_update", toolCallId: "private-tool-1", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "private-tool-1", status: "completed" },
        { sessionUpdate: "tool_call_update", toolCallId: "private-tool-1", status: "completed" },
        { sessionUpdate: "tool_call", toolCallId: "private-tool-1", title: "DUPLICATE" },
        { sessionUpdate: "tool_call", toolCallId: "private-tool-2", title: "PRIVATE FAILURE", status: "failed" },
        { sessionUpdate: "tool_call", toolCallId: "private-tool-3", title: "PRIVATE PENDING" },
        { sessionUpdate: "tool_call_update", toolCallId: "unmatched", status: "completed" }
    ]);
    assert.equal(published.attributes["autodev.acp.tool_activity.coverage"], "partial");
    assert.equal(published.attributes["autodev.acp.tool_activity.observed_calls"], 3);
    assert.equal(published.attributes["autodev.acp.tool_activity.completed_calls"], 1);
    assert.equal(published.attributes["autodev.acp.tool_activity.failed_calls"], 1);
    assert.equal(published.attributes["autodev.acp.tool_activity.unknown_outcomes"], 1);
    assert.equal(published.attributes["autodev.acp.tool_activity.unmatched_calls"], 1);
    assert.doesNotMatch(JSON.stringify(published.attributes), /PRIVATE|private-tool|unmatched"/u);
    assert.equal("autodev.acp.tool_activity.running_ms" in published.attributes, false, "untimed calls publish no time rather than zero");
    const timed = await attemptSpanOf(null, REPO_ROOT, [
        { sessionUpdate: "tool_call", toolCallId: "timed", title: "PRIVATE", status: "pending" },
        { sessionUpdate: "tool_call_update", toolCallId: "timed", status: "completed" }
    ]);
    assert.equal(typeof timed.attributes["autodev.acp.tool_activity.running_ms"], "number");
    assert.equal(typeof timed.attributes["autodev.acp.tool_activity.waiting_ms"], "number");
    const withoutUpdates = await attemptSpanOf(null);
    assert.equal(withoutUpdates.attributes["autodev.acp.tool_activity.observed_calls"], undefined);
    assert.equal(typeof timed.attributes["autodev.attempt.first_output_ms"], "number", "a tool call is the model's output");
});
