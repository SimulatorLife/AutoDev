import { randomUUID } from "node:crypto";
import { connect } from "node:net";

import { type XacpxRpcResponse, xacpxRpcResponseSchema } from "./orchestration-contracts.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;

export class XacpxOrchestrationError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.code = code;
        this.name = "XacpxOrchestrationError";
    }
}

/**
Send one bounded JSON-lines request to the canonical XACPX Router socket.
*/
export function requestXacpxOrchestration(
    socketPath: string,
    method: string,
    parameters: Record<string, unknown>,
    {
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES
    }: { readonly timeoutMs?: number; readonly maxResponseBytes?: number } = {}
): Promise<unknown> {
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
        const socket = connect(socketPath);
        let buffer = "";
        let isSettled = false;
        const finish = (error?: Error, result?: unknown): void => {
            if (isSettled) return;
            isSettled = true;
            clearTimeout(deadline);
            socket.destroy();
            if (error) reject(error);
            else resolve(result);
        };
        const deadline = setTimeout(() => finish(new Error("XACPX Router request timed out.")), timeoutMs);
        deadline.unref();
        socket.setEncoding("utf8");
        socket.once("connect", () => socket.write(JSON.stringify({ id, method, params: parameters }) + "\n"));
        socket.on("data", (chunk: string) => {
            buffer += chunk;
            if (Buffer.byteLength(buffer, "utf8") > maxResponseBytes) {
                finish(new Error("XACPX Router response exceeded its size limit."));
                return;
            }
            const newline = buffer.indexOf("\n");
            if (newline === -1) return;
            try {
                const reply: XacpxRpcResponse = xacpxRpcResponseSchema.parse(JSON.parse(buffer.slice(0, newline)));
                if (reply.id !== id) {
                    finish(new Error("XACPX Router returned a mismatched response id."));
                    return;
                }
                if (reply.ok) {
                    finish(undefined, reply.result);
                    return;
                }
                finish(new XacpxOrchestrationError(reply.error.code, reply.error.message));
            } catch (error) {
                finish(error instanceof Error ? error : new Error("XACPX Router returned an invalid response."));
            }
        });
        socket.once("error", (error) => finish(new Error("Could not reach the XACPX Router socket.", { cause: error })));
        socket.once("close", () => finish(new Error("XACPX Router closed the request before replying.")));
    });
}
