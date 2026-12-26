/**
The orchestration IPC wire as tests drive it: one newline-delimited JSON
request per connection, answered by one reply, plus a scripted ACP agent
behind a real session manager so delegated turns run without a provider.
*/
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

import { ensureLocalAdmission } from "../../src/mcp/gateway-admission.ts";
import type { OpencliRunner } from "../../src/providers/opencli-role.ts";
import { RoutingPolicy } from "../../src/router/routing.ts";
import { ROUTING_POLICY } from "../../src/router/routing-state.ts";
import { type GoalIncarnation, issueDelegationContext } from "../../src/shared/execution-context.ts";
import { readLocalAdmission } from "../../src/shared/local-admission.ts";
import { XacpxSessionManager } from "../../src/xacpx/manager.ts";
import { acpAdapterSessionConfig } from "./acp-session-config.ts";

/**
Isolated RoutingPolicy seeded with observed test models so scripted ACP
session-manager tests do not depend on live discovery or mutate global state.
*/
export function createSeededRoutingPolicy(environment: NodeJS.ProcessEnv = {}): RoutingPolicy {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile, { environment });
    policy.setDiscoveredProviderModels("claude", [{ id: "sonnet", displayName: "Sonnet", routeability: { status: "supported" } }], {
        status: "observed"
    });
    policy.setDiscoveredProviderModels("codex", [{ id: "gpt-6-luna", displayName: "GPT-6 Luna", routeability: { status: "supported" } }], {
        status: "observed"
    });
    return policy;
}

export interface RpcReply {
    readonly id: string;
    readonly ok: boolean;
    readonly result?: unknown;
    readonly error?: { readonly code: string; readonly message: string };
}

export async function sendIpc(socketPath: string, method: string, parameters: Record<string, unknown>): Promise<RpcReply> {
    const socket = createConnection(socketPath);
    try {
        await once(socket, "connect");
        const response = new Promise<RpcReply>((resolve, reject) => {
            let buffer = "";
            socket.setEncoding("utf8");
            socket.on("data", (chunk: string) => {
                buffer += chunk;
                const newline = buffer.indexOf("\n");
                if (newline === -1) return;
                try {
                    resolve(JSON.parse(buffer.slice(0, newline)) as RpcReply);
                } catch (error) {
                    reject(error);
                }
            });
            socket.once("error", reject);
            socket.once("end", () => reject(new Error("IPC socket closed before reply")));
            socket.setTimeout(10_000, () => reject(new Error(`IPC timed out: ${method}`)));
        });
        socket.write(`${JSON.stringify({ id: `${method}-${Date.now()}`, method, params: parameters })}\n`);
        return await response;
    } finally {
        socket.destroy();
    }
}

export async function rpcOk<T>(socketPath: string, method: string, parameters: Record<string, unknown>): Promise<T> {
    const reply = await sendIpc(socketPath, method, parameters);
    assert.equal(reply.ok, true, `${method} failed: ${reply.error?.message}`);
    return reply.result as T;
}

/**
Test-only helper for direct orchestration IPC suites that drive the Unix socket
without the MCP gateway: issues a real signed execution context using the
local admission secret stored in the test's isolated `CODEX_HOME`.
*/
export function issueTestDelegationContext(
    coordinatorSession: string,
    workspace: string,
    options: {
        readonly secret?: string;
        readonly codexHome?: string;
        readonly operationId?: string;
        readonly conversation?: string | null;
        readonly goal?: GoalIncarnation | null;
        readonly now?: number;
    } = {}
): string {
    let secret = options.secret;
    if (!secret) {
        const codexHome = options.codexHome ?? process.env.CODEX_HOME!;
        ensureLocalAdmission(codexHome);
        secret = readLocalAdmission(codexHome)?.secret;
        assert.ok(secret, `local admission secret missing in ${codexHome}`);
    }
    return issueDelegationContext(
        secret,
        {
            operationId: options.operationId ?? randomUUID(),
            coordinatorSession,
            workspace,
            conversation: options.conversation ?? null,
            goal: options.goal ?? null
        },
        options.now
    );
}

export function createScriptedAcpManager(
    onPrompt: (prompt: string, sessionId: string) => Promise<string>,
    options: {
        stopReason?: "end_turn" | "refusal";
        onClose?: (sessionId: string) => Promise<void>;
        policy?: RoutingPolicy;
        opencliRunner?: OpencliRunner;
    } = {}
): XacpxSessionManager {
    let counter = 0;
    return new XacpxSessionManager({
        policy: options.policy ?? createSeededRoutingPolicy(),
        ...(options.opencliRunner && { opencliRunner: options.opencliRunner }),
        acpTransportFactory: (launch) => {
            const config = acpAdapterSessionConfig(launch);
            return {
                target: new AgentApp({ name: "peer-fixture-acp" })
                    .onRequest(AGENT_METHODS.initialize, async () => ({
                        protocolVersion: PROTOCOL_VERSION,
                        agentCapabilities: { loadSession: false }
                    }))
                    .onRequest(AGENT_METHODS.session_new, async () => {
                        counter += 1;
                        return { sessionId: `acp-peer-${counter}`, configOptions: config.options() };
                    })
                    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
                        const text = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
                        const reply = await onPrompt(text, params.sessionId);
                        await client.notify("session/update", {
                            sessionId: params.sessionId,
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: reply }
                            }
                        });
                        return { stopReason: options.stopReason ?? "end_turn" };
                    })
                    .onRequest(AGENT_METHODS.session_close, async ({ params }) => {
                        await options.onClose?.(params.sessionId);
                        return {};
                    })
            };
        }
    });
}
