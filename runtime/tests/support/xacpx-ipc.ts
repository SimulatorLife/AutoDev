/**
The orchestration IPC wire as tests drive it: one newline-delimited JSON
request per connection, answered by one reply, plus a scripted ACP agent
behind a real session manager so delegated turns run without a provider.
*/
import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

import { XacpxSessionManager } from "../../src/xacpx/manager.ts";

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

export function createScriptedAcpManager(
    onPrompt: (prompt: string, sessionId: string) => Promise<string>,
    options: {
        stopReason?: "end_turn" | "refusal";
        onClose?: (sessionId: string) => Promise<void>;
    } = {}
): XacpxSessionManager {
    let counter = 0;
    return new XacpxSessionManager({
        acpTransportFactory: () => ({
            target: new AgentApp({ name: "peer-fixture-acp" })
                .onRequest(AGENT_METHODS.initialize, async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentCapabilities: { loadSession: false }
                }))
                .onRequest(AGENT_METHODS.session_new, async () => {
                    counter += 1;
                    return { sessionId: `acp-peer-${counter}` };
                })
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
        })
    });
}
