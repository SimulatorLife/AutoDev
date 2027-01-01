import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";

interface SentText {
    readonly text: string;
    readonly messageId?: string;
}

/**
The answer of one real managed turn whose agent sends exactly these texts.
*/
async function turnAnswer(sent: readonly SentText[]): Promise<string> {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-turn-text-"));
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    ensureLocalAdmission(codexHome);
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, { environment: process.env });
    policy.setDiscoveredProviderModels("claude", [{ id: "sonnet", displayName: "sonnet", routeability: { status: "supported" } }], {
        status: "observed"
    });
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: (launch) => {
            const config = acpAdapterSessionConfig(launch);
            return {
                target: new AgentApp({ name: "text-agent" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId: "acp-turn-text", configOptions: config.options() }))
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        await Promise.all(
                            sent.map(({ text, messageId }) =>
                                client.notify("session/update", {
                                    sessionId: params.sessionId,
                                    update: {
                                        sessionUpdate: "agent_message_chunk",
                                        content: { type: "text", text },
                                        ...(messageId && { messageId })
                                    }
                                })
                            )
                        );
                        return { stopReason: "end_turn" };
                    })
                    .onRequest(AGENT_METHODS.session_close, async () => ({}))
            };
        }
    });
    try {
        const result = await manager.executeTurn({
            sessionId: "child-worker-turn-text",
            role: "worker",
            cwd: path.resolve(import.meta.dirname, "../.."),
            systemPrompt: "Worker",
            promptOrTask: "do the work"
        });
        return result.outputText;
    } finally {
        await manager.closeAllSessions();
        if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousCodexHome;
        rmSync(codexHome, { recursive: true, force: true });
    }
}

test("a CLI's own notices are not part of the model's answer", async () => {
    // What Copilot CLI 1.0.129 sends: its notices carry no message id.
    const answer = await turnAnswer([
        { text: "Warning: Run /login again to use Connectors." },
        { text: 'Info: Unknown tool name in the tool excludedlist: "web_search"' },
        { text: "Info", messageId: "message-1" },
        { text: ": ready.", messageId: "message-1" },
        { text: "\n\n> **Notice:** a hook said something\n\n" },
        { text: " Done.", messageId: "message-2" }
    ]);
    assert.equal(answer, "Info: ready. Done.");
});

test("an agent that identifies no message keeps its whole answer", async () => {
    assert.equal(await turnAnswer([{ text: "All " }, { text: "done." }]), "All done.");
});
