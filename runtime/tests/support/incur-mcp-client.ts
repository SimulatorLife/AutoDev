import assert from "node:assert/strict";

import type { createAutoDevelopmentCli } from "../../src/operations/autodev.ts";

type IncurCli = ReturnType<typeof createAutoDevelopmentCli>;

export interface IncurMcpToolResult {
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
    readonly content?: readonly { readonly text?: string }[];
}

export async function callIncurMcpTool(
    cli: IncurCli,
    name: string,
    arguments_: Record<string, unknown>,
    metadata?: Record<string, unknown>
): Promise<IncurMcpToolResult> {
    const endpoint = "http://autodev.test/mcp";
    const initResponse = await cli.fetch(
        new Request(endpoint, {
            method: "POST",
            headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    clientInfo: { name: "autodev-integration-test", version: "1.0.0" }
                }
            })
        })
    );
    assert.equal(initResponse.status, 200);
    const initialized = (await initResponse.json()) as {
        readonly result?: { readonly protocolVersion?: string };
    };
    const protocolVersion = initialized.result?.protocolVersion ?? "2025-03-26";
    const sessionId = initResponse.headers.get("mcp-session-id");
    const headers = {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": protocolVersion,
        ...(sessionId && { "mcp-session-id": sessionId })
    };
    const send = (message: Record<string, unknown>) => cli.fetch(new Request(endpoint, { method: "POST", headers, body: JSON.stringify(message) }));

    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const listResponse = await send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(listResponse.status, 200);
    const listed = (await listResponse.json()) as {
        readonly result?: { readonly tools?: readonly { readonly name: string }[] };
    };
    assert.ok(
        listed.result?.tools?.some((tool) => tool.name === name),
        "Incur MCP exposes the canonical operation"
    );

    const callResponse = await send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name, arguments: arguments_, ...(metadata !== undefined && { _meta: metadata }) }
    });
    assert.equal(callResponse.status, 200);
    const called = (await callResponse.json()) as { readonly result?: IncurMcpToolResult };
    assert.ok(called.result, "Incur MCP returns an operation result");
    assert.ok(
        Array.isArray(called.result.content) && called.result.content.length > 0,
        "Incur MCP returns visible content for every operation result"
    );
    return called.result;
}
