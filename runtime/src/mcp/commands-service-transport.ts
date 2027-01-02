import { randomBytes, randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";

import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type JSONRPCMessage, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { issueSignedToken, verifySignedToken } from "../shared/signed-token.ts";
import {
    COMMANDS_SERVICE_RECOVERY_ID_PREFIX,
    COMMANDS_SERVICE_RECOVERY_METHOD,
    type CommandsServiceRecoveryRequest,
    commandsServiceRecoveryRequestSchema,
    type CommandsServiceRecoveryResponse,
    commandsServiceRecoveryResponseSchema,
    isCommandsServiceRecoveryId
} from "./commands-service-recovery.ts";

const COMMANDS_SERVICE_TRANSPORT_VERSION = 1;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_AUTH_FRAME_BYTES = 8192;
export const COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH = 4096;
export const COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS = 5000;
const RECOVERY_REQUEST_TIMEOUT_MS = 5000;
const MAX_PENDING_RECOVERY_REQUESTS = 32;
const RECOVERY_UNVERIFIED = "Commands service recovery outcome is unverified; no retry was started.";
const TRAILING_CARRIAGE_RETURN_PATTERN = /\r$/u;

const authenticationFrameSchema = z
    .object({
        type: z.literal("autodev.commands.authenticate"),
        version: z.literal(COMMANDS_SERVICE_TRANSPORT_VERSION),
        token: z.string().min(1).max(COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH)
    })
    .strict();

const readyFrameSchema = z
    .object({
        type: z.literal("autodev.commands.ready"),
        version: z.literal(COMMANDS_SERVICE_TRANSPORT_VERSION)
    })
    .strict();

export type CommandsServiceAuthenticationFrame = z.infer<typeof authenticationFrameSchema>;
const readinessNonceSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const readinessProbeSchema = z.strictObject({
    type: z.literal("autodev.commands.probe"),
    version: z.literal(COMMANDS_SERVICE_TRANSPORT_VERSION),
    nonce: readinessNonceSchema
});
const readinessProofSchema = z.strictObject({
    type: z.literal("autodev.commands.proof"),
    version: z.literal(COMMANDS_SERVICE_TRANSPORT_VERSION),
    token: z.string().min(1).max(COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH)
});
const readinessClaimsSchema = z.strictObject({
    audience: z.literal("autodev-commands-owner-readiness"),
    nonce: readinessNonceSchema,
    pid: z.number().int().positive(),
    generation: z.string().min(1).max(128),
    socketPath: z.string().min(1).max(512),
    expiresAt: z.number().int().positive()
});
const READINESS_TOKEN_VERSION = "autodev-commands-readiness-v1";
const openingFrameSchema = z.discriminatedUnion("type", [authenticationFrameSchema, readinessProbeSchema]);
export type CommandsServiceOpeningFrame = z.infer<typeof openingFrameSchema>;

function encodeLine(value: unknown, maximumBytes = MAX_FRAME_BYTES): string {
    const line = JSON.stringify(value);
    if (Buffer.byteLength(line, "utf8") > maximumBytes) {
        throw new Error("Commands service transport frame exceeds capacity.");
    }
    return line + "\n";
}

function writeLine(socket: Socket, value: unknown, maximumBytes = MAX_FRAME_BYTES): Promise<void> {
    const line = encodeLine(value, maximumBytes);
    return new Promise((resolve, reject) => {
        if (socket.destroyed || !socket.writable) {
            reject(new Error("Commands service transport is closed."));
            return;
        }
        socket.write(line, "utf8", (error?: Error | null) => {
            if (error) reject(error);
            else resolve();
        });
    });
}

class JsonLineDecoder {
    private pending = "";

    append(chunk: string): string[] {
        this.pending += chunk;
        const lines: string[] = [];
        let delimiter = this.pending.indexOf("\n");
        while (delimiter !== -1) {
            let line = this.pending.slice(0, delimiter);
            this.pending = this.pending.slice(delimiter + 1);
            if (line.endsWith("\r")) line = line.slice(0, -1);
            if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
                throw new Error("Commands service transport frame exceeds capacity.");
            }
            lines.push(line);
            delimiter = this.pending.indexOf("\n");
        }
        if (Buffer.byteLength(this.pending, "utf8") > MAX_FRAME_BYTES) {
            throw new Error("Commands service transport frame exceeds capacity.");
        }
        return lines;
    }
}

function parseJsonRpcMessage(line: string): JSONRPCMessage {
    return JSONRPCMessageSchema.parse(JSON.parse(line));
}

/**
Read the first authenticated-connection frame before creating an MCP server.
Any protocol data sent before the readiness frame is refused.
*/
function readBoundedPrivateFrame<T>(socket: Socket, schema: z.ZodType<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        let pending = "";
        let isSettled = false;
        const cleanup = (): void => {
            socket.off("data", onData);
            socket.off("error", onError);
            socket.off("close", onClose);
        };
        const fail = (error: Error): void => {
            if (isSettled) return;
            isSettled = true;
            cleanup();
            socket.destroy();
            reject(error);
        };
        const onError = (error: Error): void => fail(error);
        const onClose = (): void => fail(new Error("Commands service connection closed before authentication."));
        const onData = (chunk: string | Buffer): void => {
            pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
            const delimiter = pending.indexOf("\n");
            if (delimiter === -1) {
                if (Buffer.byteLength(pending, "utf8") > MAX_AUTH_FRAME_BYTES) {
                    fail(new Error("Commands service authentication frame exceeds capacity."));
                }
                return;
            }
            const line = pending.slice(0, delimiter).replace(TRAILING_CARRIAGE_RETURN_PATTERN, "");
            const remainder = pending.slice(delimiter + 1);
            if (Buffer.byteLength(line, "utf8") > MAX_AUTH_FRAME_BYTES || remainder.length > 0) {
                fail(new Error("Commands service authentication frame is invalid."));
                return;
            }
            let parsed: T;
            try {
                parsed = schema.parse(JSON.parse(line));
            } catch {
                fail(new Error("Commands service authentication failed."));
                return;
            }
            isSettled = true;
            cleanup();
            socket.pause();
            resolve(parsed);
        };
        socket.pause();
        socket.setEncoding("utf8");
        socket.on("data", onData);
        socket.once("error", onError);
        socket.once("close", onClose);
        socket.resume();
    });
}

/**
An opening frame is either a scoped grant or a read-only owner challenge.
*/
export function readCommandsServiceOpeningFrame(socket: Socket): Promise<CommandsServiceOpeningFrame> {
    return readBoundedPrivateFrame(socket, openingFrameSchema);
}

/**
Answer only the private owner challenge, without opening an MCP session.
*/
export async function answerCommandsServiceReadiness(
    socket: Socket,
    secret: string,
    nonce: string,
    generation: string,
    socketPath: string
): Promise<void> {
    const token = issueSignedToken(secret, READINESS_TOKEN_VERSION, readinessClaimsSchema, {
        audience: "autodev-commands-owner-readiness",
        nonce,
        pid: process.pid,
        generation,
        socketPath,
        expiresAt: Date.now() + COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS
    });
    await writeLine(socket, { type: "autodev.commands.proof", version: COMMANDS_SERVICE_TRANSPORT_VERSION, token }, MAX_AUTH_FRAME_BYTES);
    socket.destroySoon();
}

/**
A fresh challenge proves the listener owns this exact installed generation and PID.
*/
export async function isCommandsServiceOwnerReady(
    socketPath: string,
    secret: string,
    generation: string,
    pid: number,
    timeoutMs = 1000
): Promise<boolean> {
    const nonce = randomBytes(32).toString("hex");
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => socket.destroy(), timeoutMs);
    timer.unref();
    try {
        const [proof] = await Promise.all([
            readBoundedPrivateFrame(socket, readinessProofSchema),
            writeLine(socket, { type: "autodev.commands.probe", version: COMMANDS_SERVICE_TRANSPORT_VERSION, nonce }, MAX_AUTH_FRAME_BYTES)
        ]);
        const claims = verifySignedToken(secret, READINESS_TOKEN_VERSION, readinessClaimsSchema, proof.token);
        return claims?.nonce === nonce && claims.pid === pid && claims.generation === generation && claims.socketPath === socketPath;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
        socket.destroy();
    }
}

/**
The shared lifecycle of one Commands service MCP transport.

Both ends of the service speak the same JSON-line framing over the same
socket contract, so the framing, the send guard and the rule that a closed
transport notifies `onclose` exactly once have one owner. The ends differ in
how they obtain their socket and in what they check before a frame is
written, so those stay with the ends.
*/
abstract class CommandsServiceTransport implements Transport {
    private closeNotified = false;

    protected readonly decoder = new JsonLineDecoder();
    protected socket: Socket | undefined;
    protected started = false;
    protected closed = false;

    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: <T extends JSONRPCMessage>(message: T) => void;
    setProtocolVersion?: (version: string) => void;

    private notifyClose(): void {
        if (this.closeNotified) return;
        this.closeNotified = true;
        this.onclose?.();
    }

    /**
    The reason this transport may not write a frame, or null when it may.
    */
    protected sendRefusal(): Error | null {
        return null;
    }

    /**
    Decode one socket chunk and hand every complete line to this transport.
    */
    protected handleChunk(chunk: string | Buffer): void {
        const receivedText = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const lines = this.decoder.append(receivedText);
        for (const line of lines) this.handleLine(line);
    }

    protected handleLine(line: string): void {
        this.onmessage?.(parseJsonRpcMessage(line));
    }

    /**
    The peer closed the connection. The transport is closed and `onclose` is
    notified once.
    */
    protected markClosed(): void {
        this.closed = true;
        this.notifyClose();
    }

    abstract start(): Promise<void>;

    async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
        const socket = this.socket;
        if (!socket || !this.started || this.closed) throw new Error("Commands service transport is not connected.");
        const refusal = this.sendRefusal();
        if (refusal) throw refusal;
        await writeLine(socket, message);
    }

    close(): Promise<void> {
        if (!this.closed) {
            this.closed = true;
            this.socket?.destroy();
        }
        this.notifyClose();
        return Promise.resolve();
    }
}

/**
Says nothing about an earlier request: only this one is known not to have arrived.
*/
const COMMANDS_SERVICE_ABSENT =
    "The Runtime Commands service is not running, so this request did not reach it. An installation may be replacing the service; retry shortly.";

function isServiceAbsent(error: Error): boolean {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ECONNREFUSED";
}

/**
The gateway-facing MCP client transport. It authenticates the local socket
before allowing the SDK to initialize the MCP session.
*/
export class CommandsServiceClientTransport extends CommandsServiceTransport {
    private readonly socketPath: string;
    private readonly token: string;
    private startPromise: Promise<void> | undefined;
    private settleStart: ((error?: Error) => void) | undefined;
    private ready = false;
    private readonly recoveryRequests = new Map<
        string,
        {
            readonly operation: CommandsServiceRecoveryRequest["operation"];
            readonly timer: ReturnType<typeof setTimeout>;
            readonly resolve: (response: CommandsServiceRecoveryResponse) => void;
            readonly reject: (error: Error) => void;
        }
    >();

    sessionId?: string;

    constructor(options: { readonly socketPath: string; readonly token: string; readonly sessionId?: string }) {
        super();
        if (!options.socketPath || !options.token || options.token.length > COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH)
            throw new Error("Commands service transport requires a bounded socket authentication token.");
        this.socketPath = options.socketPath;
        this.token = options.token;
        if (options.sessionId !== undefined) this.sessionId = options.sessionId;
    }

    private rejectRecoveryRequest(id: string): void {
        const pending = this.recoveryRequests.get(id);
        if (!pending) return;
        this.recoveryRequests.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error(RECOVERY_UNVERIFIED));
    }

    private rejectRecoveryRequests(): void {
        for (const id of this.recoveryRequests.keys()) this.rejectRecoveryRequest(id);
    }

    private receiveRecoveryResponse(message: JSONRPCMessage): boolean {
        if (!("id" in message) || !isCommandsServiceRecoveryId(message.id)) return false;
        const pending = this.recoveryRequests.get(message.id);
        if (!pending) return true; // Ignore a late private acknowledgement, never forward it to MCP.
        this.recoveryRequests.delete(message.id);
        clearTimeout(pending.timer);
        const parsed = commandsServiceRecoveryResponseSchema.safeParse("result" in message ? message.result : undefined);
        if (parsed.success && parsed.data.operation === pending.operation) pending.resolve(parsed.data);
        else pending.reject(new Error("Commands service recovery was refused or unverified; no retry was started."));
        return true;
    }

    start(): Promise<void> {
        if (this.startPromise) return this.startPromise;
        if (this.closed) return Promise.reject(new Error("Commands service transport is closed."));
        const startCompletion = Promise.withResolvers<void>();
        this.startPromise = startCompletion.promise;
        let isStartSettled = false;
        let startTimer: ReturnType<typeof setTimeout> | undefined;
        this.settleStart = (error?: Error): void => {
            if (isStartSettled) return;
            isStartSettled = true;
            clearTimeout(startTimer);
            this.settleStart = undefined;
            if (error) {
                startCompletion.reject(error);
                return;
            }
            startCompletion.resolve();
        };
        try {
            const socket = createConnection(this.socketPath);
            this.socket = socket;
            socket.setEncoding("utf8");

            const fail = (cause: Error): void => {
                const error = isServiceAbsent(cause) ? new Error(COMMANDS_SERVICE_ABSENT, { cause }) : cause;
                if (!this.ready) this.settleStart?.(error);
                socket.destroy();
                this.onerror?.(error);
            };
            startTimer = setTimeout(
                () => fail(new Error("Commands service readiness timed out before authentication completed.")),
                COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS
            );
            startTimer.unref();
            socket.on("error", fail);
            socket.on("close", () => {
                if (!this.ready) this.settleStart?.(new Error("Commands service rejected the internal connection."));
                this.rejectRecoveryRequests();
                this.markClosed();
            });
            socket.on("data", (chunk: string | Buffer) => {
                try {
                    this.handleChunk(chunk);
                } catch {
                    fail(new Error("Invalid Commands service response."));
                }
            });
            socket.once("connect", () => {
                void writeLine(
                    socket,
                    {
                        type: "autodev.commands.authenticate",
                        version: COMMANDS_SERVICE_TRANSPORT_VERSION,
                        token: this.token
                    },
                    MAX_AUTH_FRAME_BYTES
                ).catch((error: unknown) => fail(error instanceof Error ? error : new Error("Commands service authentication failed.")));
            });
        } catch {
            this.settleStart?.(new Error("Commands service connection failed."));
            this.socket?.destroy();
            this.markClosed();
        }
        return this.startPromise;
    }

    /**
    Private gateway-only request. A delivery failure is uncertainty, not retry permission.
    */
    requestHostedRecovery(request: CommandsServiceRecoveryRequest): Promise<CommandsServiceRecoveryResponse> {
        if (!this.ready || this.closed || this.recoveryRequests.size >= MAX_PENDING_RECOVERY_REQUESTS) {
            return Promise.reject(new Error(RECOVERY_UNVERIFIED));
        }
        const payload = commandsServiceRecoveryRequestSchema.parse(request);
        const id = COMMANDS_SERVICE_RECOVERY_ID_PREFIX + randomUUID();
        const completion = Promise.withResolvers<CommandsServiceRecoveryResponse>();
        const timer = setTimeout(() => this.rejectRecoveryRequest(id), RECOVERY_REQUEST_TIMEOUT_MS);
        timer.unref();
        this.recoveryRequests.set(id, { operation: payload.operation, timer, resolve: completion.resolve, reject: completion.reject });
        void super
            .send({ jsonrpc: "2.0", id, method: COMMANDS_SERVICE_RECOVERY_METHOD, params: payload })
            .catch(() => this.rejectRecoveryRequest(id));
        return completion.promise;
    }

    override close(): Promise<void> {
        if (!this.ready) this.settleStart?.(new Error("Commands service connection closed before readiness."));
        this.rejectRecoveryRequests();
        return super.close();
    }

    override send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
        if (
            ("method" in message && message.method === COMMANDS_SERVICE_RECOVERY_METHOD) ||
            ("id" in message && isCommandsServiceRecoveryId(message.id))
        ) {
            return Promise.reject(new Error("Commands service private recovery must use its authenticated request path."));
        }
        return super.send(message, options);
    }

    /**
    The first frame is readiness; later frames are native MCP messages or
    acknowledgements for the private gateway recovery capability.
    */
    protected override handleLine(line: string): void {
        if (this.closed || this.socket?.destroyed) return;
        if (this.ready) {
            const message = parseJsonRpcMessage(line);
            if (!this.receiveRecoveryResponse(message)) this.onmessage?.(message);
            return;
        }
        const frame = readyFrameSchema.parse(JSON.parse(line));
        if (frame.type !== "autodev.commands.ready") throw new Error("Commands service rejected the internal connection.");
        this.ready = true;
        this.started = true;
        this.settleStart?.();
    }
}

/**
The authenticated server side of one MCP connection. The service creates it
only after validating the scoped grant token.
*/
type CommandsServiceProtocolCapability =
    | { readonly kind: "discovery" }
    | { readonly kind: "execution"; readonly recoverHosted?: (request: CommandsServiceRecoveryRequest) => CommandsServiceRecoveryResponse };

export class CommandsServiceServerTransport extends CommandsServiceTransport {
    private readonly ownedSocket: Socket;
    private readonly isAuthorized: () => boolean;
    private readonly capability: CommandsServiceProtocolCapability;
    private ready = false;

    readonly sessionId: string;

    constructor(socket: Socket, sessionId: string, isAuthorized: () => boolean, capability: CommandsServiceProtocolCapability) {
        super();
        this.ownedSocket = socket;
        this.socket = socket;
        this.sessionId = sessionId;
        this.isAuthorized = isAuthorized;
        this.capability = capability;
    }

    private async writeReadyFrame(): Promise<void> {
        try {
            await writeLine(this.ownedSocket, { type: "autodev.commands.ready", version: COMMANDS_SERVICE_TRANSPORT_VERSION }, MAX_AUTH_FRAME_BYTES);
        } catch {
            await this.close();
            throw new Error("Commands service readiness could not be delivered.");
        }
    }

    start(): Promise<void> {
        if (this.started) return Promise.resolve();
        if (this.closed || this.ownedSocket.destroyed) return Promise.reject(new Error("Commands service transport is closed."));
        this.started = true;
        const socket = this.ownedSocket;
        socket.setEncoding("utf8");
        socket.on("error", (error) => this.onerror?.(error));
        socket.on("close", () => this.markClosed());
        socket.on("data", (chunk: string | Buffer) => {
            try {
                this.handleChunk(chunk);
            } catch (error) {
                this.onerror?.(error instanceof Error ? error : new Error("Invalid Commands service request."));
                this.close();
            }
        });
        socket.resume();
        return Promise.resolve();
    }

    /**
    The service publishes readiness only after attaching the exact current
    connection owner. The write is the linearization point; a valid client
    may respond immediately, before its write callback settles.
    */
    publishReady(): Promise<void> {
        if (!this.started || this.closed || this.ready || this.ownedSocket.destroyed || this.ownedSocket.readableLength > 0 || !this.isAuthorized()) {
            void this.close();
            throw new Error("Commands service transport cannot publish readiness.");
        }
        this.ready = true;
        return this.writeReadyFrame();
    }

    protected override handleLine(line: string): void {
        if (!this.ready || !this.isAuthorized()) {
            void this.close();
            return;
        }
        const message = parseJsonRpcMessage(line);
        if (this.capability.kind === "discovery") {
            if (
                "method" in message &&
                (("id" in message && ["initialize", "ping", "tools/list"].includes(message.method)) ||
                    (!("id" in message) && message.method === "notifications/initialized"))
            ) {
                this.onmessage?.(message);
            } else if ("method" in message && "id" in message) {
                void this.send({
                    jsonrpc: "2.0",
                    id: message.id,
                    error: { code: -32_602, message: "Commands service discovery cannot execute or recover tasks." }
                }).catch(() => this.close());
            } else {
                void this.close();
            }
            return;
        }
        if ("method" in message && message.method === COMMANDS_SERVICE_RECOVERY_METHOD) {
            if (!("id" in message) || !isCommandsServiceRecoveryId(message.id)) {
                void this.close();
                return;
            }
            const id = message.id;
            const parsed = commandsServiceRecoveryRequestSchema.safeParse(message.params);
            let reply: JSONRPCMessage;
            try {
                if (!parsed.success || !this.capability.recoverHosted) throw new Error("Commands service private recovery denied.");
                const result = this.capability.recoverHosted(parsed.data);
                reply = { jsonrpc: "2.0", id, result };
            } catch {
                reply = { jsonrpc: "2.0", id, error: { code: -32_602, message: "Commands service private recovery refused." } };
            }
            void this.send(reply).catch(() => this.close());
            return;
        }
        if ("id" in message && isCommandsServiceRecoveryId(message.id)) {
            void this.close();
            return;
        }
        this.onmessage?.(message);
    }

    /**
    A grant that is no longer current stops the frame and the connection.
    */
    protected override sendRefusal(): Error | null {
        if (!this.ready) return new Error("Commands service transport is not ready.");
        if (this.isAuthorized()) return null;
        this.close();
        return new Error("Commands service grant expired or was revoked.");
    }

    /**
    A connection whose grant is no longer current carries no message.
    */
    protected override handleChunk(chunk: string | Buffer): void {
        if (!this.ready || !this.isAuthorized()) {
            void this.close();
            return;
        }
        super.handleChunk(chunk);
    }
}
