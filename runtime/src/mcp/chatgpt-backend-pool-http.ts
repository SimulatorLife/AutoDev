/**
Loopback Streamable HTTP server for the pooled MCP backend host.
*/
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { isRecord } from "@simulatorlife/autodev-core";

type JsonRecord = Record<string, unknown>;

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MCP_BACKEND_PATH_PATTERN = /^\/mcp\/([a-zA-Z0-9_.-]+)$/u;

interface PoolHttpSession {
    readonly id: string;
    sse?: ServerResponse | undefined;
    lastSeen: number;
    readonly activeRequests: Set<symbol>;
}

/**
The outcome of admitting one transport session. The bounded retention refuses
an admission explicitly when it cannot prove an idle transport to retire.
*/
type PoolHttpSessionAdmission =
    { readonly admitted: true; readonly session: PoolHttpSession } | { readonly admitted: false; readonly message: string };

export interface PoolHttpRoute {
    getSession(sessionId: string): PoolHttpSession | undefined;
    createSession(): PoolHttpSessionAdmission;
    deleteSession(sessionId: string): void;
    attachSse(session: PoolHttpSession, response: ServerResponse): void;
    handleRequest(message: JsonRecord, sessionId: string, signal?: AbortSignal): Promise<JsonRecord | null>;
}

function isTimingSafeBearerMatch(header: string | undefined, expectedToken: string): boolean {
    if (!header) return false;
    const expected = `Bearer ${expectedToken}`;
    const actualBuffer = Buffer.from(header, "utf8");
    const expectedBuffer = Buffer.from(expected, "utf8");
    if (actualBuffer.length !== expectedBuffer.length) return false;
    return timingSafeEqual(actualBuffer, expectedBuffer);
}

async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > MAX_BODY_BYTES) {
            throw new Error("Request body exceeds limit");
        }
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

function sendJsonRpcError(response: ServerResponse, statusCode: number, code: number, message: string): void {
    response.writeHead(statusCode, { "content-type": "application/json" }).end(
        JSON.stringify({
            jsonrpc: "2.0",
            error: { code, message },
            id: null
        })
    );
}

function admitInitializeSession(controller: PoolHttpRoute, hasInitialize: boolean, response: ServerResponse): PoolHttpSession | null {
    if (hasInitialize) {
        const admission = controller.createSession();
        if (!admission.admitted) {
            sendJsonRpcError(response, 503, -32_000, admission.message);
            return null;
        }
        return admission.session;
    }
    sendJsonRpcError(response, 400, -32_000, "Missing Mcp-Session-Id");
    return null;
}

async function parseJsonRpcMessages(
    request: IncomingMessage,
    response: ServerResponse
): Promise<{ readonly messages: JsonRecord[]; readonly isBatch: boolean } | null> {
    let payload: unknown;
    try {
        payload = JSON.parse(await readBody(request));
    } catch {
        sendJsonRpcError(response, 400, -32_700, "Parse error");
        return null;
    }
    const isBatch = Array.isArray(payload);
    const rawMessages: unknown[] = Array.isArray(payload) ? (payload as unknown[]) : [payload];
    if (rawMessages.length === 0 || !rawMessages.every(isRecord)) {
        sendJsonRpcError(response, 400, -32_600, "Invalid JSON-RPC payload");
        return null;
    }
    return { messages: rawMessages, isBatch };
}

async function dispatchJsonRpcMessages(
    controller: PoolHttpRoute,
    session: PoolHttpSession,
    messages: readonly JsonRecord[],
    response: ServerResponse
): Promise<{ readonly responses: JsonRecord[]; readonly aborted: boolean }> {
    // The HTTP response owns this invocation, not the session's SSE
    // stream or another request with the same client JSON-RPC ID.
    const invocation = new AbortController();
    const onClose = () => {
        if (!response.writableFinished) invocation.abort();
    };
    response.once("close", onClose);
    if (response.destroyed) invocation.abort();
    const responses: JsonRecord[] = [];
    try {
        for (const message of messages) {
            if (invocation.signal.aborted) break;
            // Sequential per-POST message ordering matches JSON-RPC batch semantics.
            // eslint-disable-next-line no-await-in-loop -- preserve message order within one POST batch
            const reply = await controller.handleRequest(message, session.id, invocation.signal);
            if (reply) responses.push(reply);
        }
    } finally {
        response.off("close", onClose);
    }
    return { responses, aborted: invocation.signal.aborted };
}

async function handleJsonRpcPost(
    request: IncomingMessage,
    response: ServerResponse,
    controller: PoolHttpRoute,
    sessionIdHeader: string | null
): Promise<void> {
    const requestActivity = Symbol("http-post");
    let activeSession: PoolHttpSession | null = null;
    try {
        if (sessionIdHeader) {
            const existing = controller.getSession(sessionIdHeader);
            if (!existing) {
                sendJsonRpcError(response, 404, -32_001, "Session not found");
                return;
            }
            activeSession = existing;
            activeSession.activeRequests.add(requestActivity);
        }

        const parsed = await parseJsonRpcMessages(request, response);
        if (!parsed) return;
        const { messages, isBatch } = parsed;
        const hasInitialize = messages.some((message) => message.method === "initialize");
        if (!activeSession) {
            const admitted = admitInitializeSession(controller, hasInitialize, response);
            if (!admitted) return;
            activeSession = admitted;
            activeSession.activeRequests.add(requestActivity);
        }
        const session = activeSession;
        const { responses, aborted } = await dispatchJsonRpcMessages(controller, session, messages, response);
        if (aborted) {
            if (hasInitialize) controller.deleteSession(session.id);
            return;
        }

        // If initialization failed, do not retain an uninitialized session entry.
        if (hasInitialize && responses.some((reply) => reply.error)) {
            controller.deleteSession(session.id);
        }

        if (responses.length === 0) {
            response.writeHead(202, { "mcp-session-id": session.id }).end();
            return;
        }

        const body = isBatch ? responses : responses[0];
        response
            .writeHead(200, {
                "content-type": "application/json",
                "mcp-session-id": session.id
            })
            .end(JSON.stringify(body));
    } finally {
        if (activeSession) {
            activeSession.activeRequests.delete(requestActivity);
            activeSession.lastSeen = Date.now();
        }
    }
}

async function handlePoolHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
    token: string,
    resolveRoute: (routeKey: string) => PoolHttpRoute | undefined
): Promise<void> {
    if (!isTimingSafeBearerMatch(request.headers.authorization, token)) {
        sendJsonRpcError(response, 401, -32_000, "Unauthorized");
        return;
    }

    const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (parsedUrl.pathname === "/readyz" && request.method === "GET") {
        response.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
        return;
    }

    const match = MCP_BACKEND_PATH_PATTERN.exec(parsedUrl.pathname);
    const controller = match?.[1] ? resolveRoute(match[1]) : undefined;
    if (!controller) {
        sendJsonRpcError(response, 404, -32_001, "Unknown MCP backend");
        return;
    }

    const rawSessionId = request.headers["mcp-session-id"];
    const sessionIdHeader = typeof rawSessionId === "string" && rawSessionId.trim() ? rawSessionId.trim() : null;

    if (request.method === "DELETE") {
        if (sessionIdHeader) controller.deleteSession(sessionIdHeader);
        response.writeHead(204).end();
        return;
    }

    if (request.method === "GET") {
        if (!sessionIdHeader) {
            response.writeHead(400).end("Missing Mcp-Session-Id");
            return;
        }
        const session = controller.getSession(sessionIdHeader);
        if (!session) {
            response.writeHead(404).end("Session not found");
            return;
        }
        controller.attachSse(session, response);
        return;
    }

    if (request.method !== "POST") {
        response.writeHead(405).end("Method not allowed");
        return;
    }

    await handleJsonRpcPost(request, response, controller, sessionIdHeader);
}

/**
Create and listen on the loopback HTTP backend pool server.
*/
export async function createBackendPoolHttpServer(
    token: string,
    resolveRoute: (routeKey: string) => PoolHttpRoute | undefined
): Promise<{ readonly server: Server; readonly port: number }> {
    const server = createServer((request, response) => {
        void handlePoolHttpRequest(request, response, token, resolveRoute).catch(() => {
            if (!response.headersSent) {
                sendJsonRpcError(response, 500, -32_603, "Internal backend pool error");
            }
        });
    });

    // Approved commands such as full regression or build suites can exceed
    // Node's default 300s HTTP request timeout. Per-request deadlines are
    // enforced explicitly by sendRawRequest / commandRequestTimeout.
    server.requestTimeout = 0;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
        server.close();
        throw new Error("Failed to bind loopback MCP backend pool");
    }
    return { server, port: address.port };
}
