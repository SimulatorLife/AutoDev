import { createConnection, type Socket } from "node:net";

import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type JSONRPCMessage, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const COMMANDS_SERVICE_TRANSPORT_VERSION = 1;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_AUTH_FRAME_BYTES = 8192;
const TRAILING_CARRIAGE_RETURN_PATTERN = /\r$/u;

const authenticationFrameSchema = z
    .object({
        type: z.literal("autodev.commands.authenticate"),
        version: z.literal(COMMANDS_SERVICE_TRANSPORT_VERSION),
        token: z.string().min(1).max(4096)
    })
    .strict();

const readyFrameSchema = z
    .object({
        type: z.literal("autodev.commands.ready"),
        version: z.literal(COMMANDS_SERVICE_TRANSPORT_VERSION)
    })
    .strict();

export interface CommandsServiceAuthenticationFrame {
    readonly type: "autodev.commands.authenticate";
    readonly version: typeof COMMANDS_SERVICE_TRANSPORT_VERSION;
    readonly token: string;
}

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
export function readCommandsServiceAuthenticationFrame(socket: Socket): Promise<CommandsServiceAuthenticationFrame> {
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
            let parsed: CommandsServiceAuthenticationFrame;
            try {
                parsed = authenticationFrameSchema.parse(JSON.parse(line));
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

export function sendCommandsServiceReady(socket: Socket): Promise<void> {
    return writeLine(
        socket,
        {
            type: "autodev.commands.ready",
            version: COMMANDS_SERVICE_TRANSPORT_VERSION
        },
        MAX_AUTH_FRAME_BYTES
    );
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
The gateway-facing MCP client transport. It authenticates the local socket
before allowing the SDK to initialize the MCP session.
*/
export class CommandsServiceClientTransport extends CommandsServiceTransport {
    private readonly socketPath: string;
    private readonly token: string;
    private startPromise: Promise<void> | undefined;
    private settleStart: ((error?: Error) => void) | undefined;
    private ready = false;

    sessionId?: string;

    constructor(options: { readonly socketPath: string; readonly token: string; readonly sessionId?: string }) {
        super();
        if (!options.socketPath || !options.token) throw new Error("Commands service transport requires a socket and authentication token.");
        this.socketPath = options.socketPath;
        this.token = options.token;
        if (options.sessionId !== undefined) this.sessionId = options.sessionId;
    }

    start(): Promise<void> {
        if (this.startPromise) return this.startPromise;
        if (this.closed) return Promise.reject(new Error("Commands service transport is closed."));
        const startCompletion = Promise.withResolvers<void>();
        this.startPromise = startCompletion.promise;
        let isStartSettled = false;
        this.settleStart = (error?: Error): void => {
            if (isStartSettled) return;
            isStartSettled = true;
            if (error) {
                startCompletion.reject(error);
                return;
            }
            startCompletion.resolve();
        };
        {
            const socket = createConnection(this.socketPath);
            this.socket = socket;
            socket.setEncoding("utf8");

            const fail = (error: Error): void => {
                this.onerror?.(error);
                if (!this.ready) this.settleStart?.(error);
                socket.destroy();
            };
            socket.on("error", fail);
            socket.on("close", () => {
                if (!this.ready) this.settleStart?.(new Error("Commands service rejected the internal connection."));
                this.markClosed();
            });
            socket.on("data", (chunk: string | Buffer) => {
                try {
                    this.handleChunk(chunk);
                } catch (error) {
                    fail(error instanceof Error ? error : new Error("Invalid Commands service response."));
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
        }
        return this.startPromise;
    }

    /**
    The first frame is the readiness frame; every frame after it is a
    JSON-RPC message.
    */
    protected override handleLine(line: string): void {
        if (this.ready) {
            super.handleLine(line);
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
export class CommandsServiceServerTransport extends CommandsServiceTransport {
    private readonly ownedSocket: Socket;
    private readonly isAuthorized: () => boolean;

    readonly sessionId: string;

    constructor(socket: Socket, sessionId: string, isAuthorized: () => boolean) {
        super();
        this.ownedSocket = socket;
        this.socket = socket;
        this.sessionId = sessionId;
        this.isAuthorized = isAuthorized;
    }

    start(): Promise<void> {
        if (this.started) return Promise.resolve();
        if (this.closed) return Promise.reject(new Error("Commands service transport is closed."));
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
    A grant that is no longer current stops the frame and the connection.
    */
    protected override sendRefusal(): Error | null {
        if (this.isAuthorized()) return null;
        this.close();
        return new Error("Commands service grant expired or was revoked.");
    }

    /**
    A connection whose grant is no longer current carries no message.
    */
    protected override handleChunk(chunk: string | Buffer): void {
        if (!this.isAuthorized()) {
            this.close();
            return;
        }
        super.handleChunk(chunk);
    }
}
