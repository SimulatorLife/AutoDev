import assert from "node:assert/strict";

/**
JSON-RPC 2.0 reply envelope as an MCP endpoint returns it over HTTP.

`result` stays loosely typed because each test asserts on the method-specific
payload it expects, often by parsing it with the MCP SDK schemas. The envelope
itself is checked by {@link readJsonRpcReply}.
*/
export interface JsonRpcReply {
    readonly jsonrpc: "2.0";
    readonly id?: string | number | null;
    readonly result?: any;
    readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

/**
Decode an HTTP response body as a JSON-RPC 2.0 reply, failing the test when
the body is not one.
*/
export async function readJsonRpcReply(response: Response): Promise<JsonRpcReply> {
    const body: unknown = await response.json();
    assert.ok(
        typeof body === "object" && body !== null && "jsonrpc" in body && body.jsonrpc === "2.0",
        `expected a JSON-RPC 2.0 reply, got ${JSON.stringify(body)}`
    );
    return body as JsonRpcReply;
}

/**
Assert that a JSON-RPC reply is an error whose message matches the pattern.
*/
export function assertJsonRpcError(reply: JsonRpcReply, pattern: RegExp): void {
    assert.ok(reply.error, `expected a JSON-RPC error, got ${JSON.stringify(reply)}`);
    assert.match(reply.error.message, pattern);
}
