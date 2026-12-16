import { createConnection, type Socket } from "node:net";

import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type JSONRPCMessage, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const COMMANDS_SERVICE_TRANSPORT_VERSION = 1;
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

function notifyTransportClosed(isNotified: boolean, markNotified: () => void, onclose?: () => void): void {
    if (isNotified) return;
    markNotified();
    onclose?.();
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
The gateway-facing MCP client transport. It authenticates the local socket
before allowing the SDK to initialize the MCP session.
*/
export class CommandsServiceClientTransport implements Transport {
    private readonly socketPath: string;
    private readonly token: string;
    private readonly decoder = new JsonLineDecoder();
    private socket: Socket | undefined;
    private startPromise: Promise<void> | undefined;
    private started = false;
    private closed = false;
    private ready = false;
    private closeNotified = false;

    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: <T extends JSONRPCMessage>(message: T) => void;
    sessionId?: string;
    setProtocolVersion?: (version: string) => void;

    constructor(options: { readonly socketPath: string; readonly token: string; readonly sessionId?: string }) {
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
        const settleStart = (error?: Error): void => {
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
                if (!this.ready) settleStart(error);
                socket.destroy();
            };
            socket.on("error", fail);
            socket.on("close", () => {
                this.closed = true;
                if (!this.ready) settleStart(new Error("Commands service rejected the internal connection."));
                notifyTransportClosed(
                    this.closeNotified,
                    () => {
                        this.closeNotified = true;
                    },
                    this.onclose
                );
            });
            socket.on("data", (chunk: string | Buffer) => {
                try {
                    const receivedText = typeof chunk === "string" ? chunk : chunk.toString("utf8");
                    const lines = this.decoder.append(receivedText);
                    for (const line of lines) {
                        if (!this.ready) {
                            const frame = readyFrameSchema.parse(JSON.parse(line));
                            if (frame.type !== "autodev.commands.ready") {
                                throw new Error("Commands service rejected the internal connection.");
                            }
                            this.ready = true;
                            this.started = true;
                            settleStart();
                            continue;
                        }
                        this.onmessage?.(parseJsonRpcMessage(line));
                    }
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

    async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
        if (!this.started || this.closed || !this.socket) throw new Error("Commands service transport is not connected.");
        await writeLine(this.socket, message);
    }

    close(): Promise<void> {
        if (this.closed) {
            notifyTransportClosed(
                this.closeNotified,
                () => {
                    this.closeNotified = true;
                },
                this.onclose
            );
            return Promise.resolve();
        }
        this.closed = true;
        this.socket?.destroy();
        notifyTransportClosed(
            this.closeNotified,
            () => {
                this.closeNotified = true;
            },
            this.onclose
        );
        return Promise.resolve();
    }
}

/**
The authenticated server side of one MCP connection. The service creates it
only after validating the scoped grant token.
*/
export class CommandsServiceServerTransport implements Transport {
    private readonly socket: Socket;
    private readonly isAuthorized: () => boolean;
    private readonly decoder = new JsonLineDecoder();
    private started = false;
    private closed = false;
    private closeNotified = false;

    readonly sessionId: string;
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: <T extends JSONRPCMessage>(message: T) => void;
    setProtocolVersion?: (version: string) => void;

    constructor(socket: Socket, sessionId: string, isAuthorized: () => boolean) {
        this.socket = socket;
        this.sessionId = sessionId;
        this.isAuthorized = isAuthorized;
    }

    start(): Promise<void> {
        if (this.started) return Promise.resolve();
        if (this.closed) return Promise.reject(new Error("Commands service transport is closed."));
        this.started = true;
        this.socket.setEncoding("utf8");
        this.socket.on("error", (error) => this.onerror?.(error));
        this.socket.on("close", () => {
            this.closed = true;
            notifyTransportClosed(
                this.closeNotified,
                () => {
                    this.closeNotified = true;
                },
                this.onclose
            );
        });
        this.socket.on("data", (chunk: string | Buffer) => {
            try {
                if (!this.isAuthorized()) {
                    this.close();
                    return;
                }
                const receivedText = typeof chunk === "string" ? chunk : chunk.toString("utf8");
                const lines = this.decoder.append(receivedText);
                for (const line of lines) {
                    this.onmessage?.(parseJsonRpcMessage(line));
                }
            } catch (error) {
                this.onerror?.(error instanceof Error ? error : new Error("Invalid Commands service request."));
                this.close();
            }
        });
        this.socket.resume();
        return Promise.resolve();
    }

    async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
        if (!this.started || this.closed) throw new Error("Commands service transport is not connected.");
        if (!this.isAuthorized()) {
            this.close();
            throw new Error("Commands service grant expired or was revoked.");
        }
        await writeLine(this.socket, message);
    }

    close(): Promise<void> {
        if (this.closed) {
            notifyTransportClosed(
                this.closeNotified,
                () => {
                    this.closeNotified = true;
                },
                this.onclose
            );
            return Promise.resolve();
        }
        this.closed = true;
        this.socket.destroy();
        notifyTransportClosed(
            this.closeNotified,
            () => {
                this.closeNotified = true;
            },
            this.onclose
        );
        return Promise.resolve();
    }
}
