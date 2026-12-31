import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import {
    COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH,
    COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS,
    CommandsServiceClientTransport,
    CommandsServiceServerTransport
} from "../src/mcp/commands-service-transport.ts";
import { didSettleWithin, didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";

const SOCKET_FILE = "/commands.sock";
const TOKEN = "client-authentication-token";
const PING: JSONRPCMessage = { jsonrpc: "2.0", id: 1, method: "ping" };

const sleep = (ms: number): Promise<void> => delay(ms);

async function didObserve(isReady: () => boolean): Promise<boolean> {
    return didWaitForProbe({ probe: async () => isReady(), sleep }, 5000);
}

/**
A peer that speaks the transport's framing. It answers the first frame with a
readiness frame and echoes every later frame back to the sender.
*/
interface Peer {
    readonly socketPath: string;
    readonly received: string[];
    close(): Promise<void>;
}

async function startPeer(options: { readonly firstFrame?: unknown; readonly isSilent?: boolean } = {}): Promise<Peer> {
    const directory = createShortTemporaryDirectory("adcs-peer-", Buffer.byteLength(SOCKET_FILE));
    const socketPath = path.join(directory, "commands.sock");
    const received: string[] = [];
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        let pending = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
            pending += chunk;
            let delimiter = pending.indexOf("\n");
            while (delimiter !== -1) {
                const line = pending.slice(0, delimiter);
                pending = pending.slice(delimiter + 1);
                received.push(line);
                const answer = received.length === 1 ? JSON.stringify(options.firstFrame ?? { type: "autodev.commands.ready", version: 1 }) : line;
                if (!options.isSilent) socket.write(answer + "\n");
                delimiter = pending.indexOf("\n");
            }
        });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return {
        socketPath,
        received,
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            rmSync(directory, { recursive: true, force: true });
        }
    };
}

/**
A peer that connects to a transport the service owns.
*/
interface ConnectedPeer {
    readonly received: string[];
    send(value: unknown): void;
    close(): void;
}

async function connectPeer(socketPath: string): Promise<ConnectedPeer> {
    const socket = connect(socketPath);
    await once(socket, "connect");
    socket.setEncoding("utf8");
    const received: string[] = [];
    let pending = "";
    socket.on("data", (chunk: string) => {
        pending += chunk;
        let delimiter = pending.indexOf("\n");
        while (delimiter !== -1) {
            const line = pending.slice(0, delimiter);
            pending = pending.slice(delimiter + 1);
            received.push(line);
            delimiter = pending.indexOf("\n");
        }
    });
    return {
        received,
        send: (value: unknown) => {
            socket.write(JSON.stringify(value) + "\n");
        },
        close: () => socket.destroy()
    };
}

interface ServerHarness {
    readonly socketPath: string;
    transport(): Promise<CommandsServiceServerTransport>;
    close(): Promise<void>;
}

async function startServerHarness(isAuthorized: () => boolean): Promise<ServerHarness> {
    const directory = createShortTemporaryDirectory("adcs-srv-", Buffer.byteLength(SOCKET_FILE));
    const socketPath = path.join(directory, "commands.sock");
    const sockets = new Set<Socket>();
    let accepted: CommandsServiceServerTransport | undefined;
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        accepted = new CommandsServiceServerTransport(socket, "service-session-for-test", isAuthorized, { kind: "execution" });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return {
        socketPath,
        transport: async () => {
            const found = await didObserve(() => accepted !== undefined);
            assert.ok(found, "the service accepted no connection");
            if (!accepted) throw new Error("the service accepted no connection");
            return accepted;
        },
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            rmSync(directory, { recursive: true, force: true });
        }
    };
}

/**
The contract both ends of the service honor: nothing is written before the
transport is started, a frame reaches the peer as one newline-delimited JSON
line, the peer is notified once, and a closed transport writes nothing more.
*/
async function assertSharedTransportContract(options: {
    readonly transport: Transport;
    readonly peer: { readonly received: string[] };
    readonly start: () => Promise<void>;
}): Promise<void> {
    await assert.rejects(() => options.transport.send(PING), /not connected/);

    await options.start();
    await options.transport.send(PING);

    const delivered = await didObserve(() => options.peer.received.includes(JSON.stringify(PING)));
    assert.ok(delivered, "the peer received no frame");
    for (const line of options.peer.received) {
        assert.doesNotThrow(() => JSON.parse(line), "a frame arrived as more than one line");
    }

    let notifications = 0;
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- the MCP transport contract is a callback property, not an EventTarget.
    options.transport.onclose = () => {
        notifications += 1;
    };
    await options.transport.close();
    await options.transport.close();
    assert.equal(notifications, 1);

    await assert.rejects(() => options.transport.send(PING), /not connected/);
}

test("the client end honors the shared transport contract", async (t) => {
    const peer = await startPeer();
    t.after(() => peer.close());
    const transport = new CommandsServiceClientTransport({ socketPath: peer.socketPath, token: TOKEN });
    const message = Promise.withResolvers<JSONRPCMessage>();
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport has a callback property, not EventTarget.
    transport.onmessage = message.resolve;
    await assertSharedTransportContract({ transport, peer, start: () => transport.start() });
    assert.deepEqual(await message.promise, PING, "the peer echoes an actual JSON-RPC message, not an encoded JSON string");
});

test("the server end honors the shared transport contract", async (t) => {
    const isAuthorized = true;
    const harness = await startServerHarness(() => isAuthorized);
    const peer = await connectPeer(harness.socketPath);
    t.after(async () => {
        peer.close();
        await harness.close();
    });
    const transport = await harness.transport();
    await assertSharedTransportContract({
        transport,
        peer,
        start: async () => {
            await transport.start();
            await assert.rejects(transport.send(PING), /not ready/u);
            await transport.publishReady();
        }
    });
});

test("the client end authenticates with its token before it is ready", async (t) => {
    const peer = await startPeer();
    t.after(() => peer.close());
    const transport = new CommandsServiceClientTransport({ socketPath: peer.socketPath, token: TOKEN });
    await transport.start();
    const authenticated = await didObserve(() => peer.received.length > 0);
    assert.ok(authenticated, "the peer received no authentication frame");
    assert.deepEqual(JSON.parse(peer.received[0] ?? ""), {
        type: "autodev.commands.authenticate",
        version: 1,
        token: TOKEN
    });
});

test("the client end refuses a first frame that is not the readiness frame", async (t) => {
    const peer = await startPeer({ firstFrame: { type: "autodev.commands.other", version: 1 } });
    t.after(() => peer.close());
    const transport = new CommandsServiceClientTransport({ socketPath: peer.socketPath, token: TOKEN });
    await assert.rejects(() => transport.start());
});

test("the server end refuses a frame whose grant is no longer current", async (t) => {
    let isAuthorized = true;
    const harness = await startServerHarness(() => isAuthorized);
    const peer = await connectPeer(harness.socketPath);
    t.after(async () => {
        peer.close();
        await harness.close();
    });
    const transport = await harness.transport();
    await transport.start();
    await transport.publishReady();
    let notifications = 0;
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- the MCP transport contract is a callback property, not an EventTarget.
    transport.onclose = () => {
        notifications += 1;
    };
    isAuthorized = false;
    await assert.rejects(() => transport.send(PING), /grant expired or was revoked/);
    assert.equal(notifications, 1);
});

test("the server end delivers no message that arrives after the grant was revoked", async (t) => {
    let isAuthorized = true;
    const harness = await startServerHarness(() => isAuthorized);
    const peer = await connectPeer(harness.socketPath);
    t.after(async () => {
        peer.close();
        await harness.close();
    });
    const transport = await harness.transport();
    await transport.start();
    await transport.publishReady();
    const delivered: JSONRPCMessage[] = [];
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- the MCP transport contract is a callback property, not an EventTarget.
    transport.onmessage = (message) => {
        delivered.push(message);
    };
    let notifications = 0;
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- the MCP transport contract is a callback property, not an EventTarget.
    transport.onclose = () => {
        notifications += 1;
    };
    isAuthorized = false;
    peer.send(PING);
    const closed = await didObserve(() => notifications > 0);
    assert.ok(closed, "the transport stayed open after the grant was revoked");
    assert.deepEqual(delivered, []);
});

test("a silent ready peer expires the exact client start without replay", { timeout: 10_000 }, async (t) => {
    const peer = await startPeer({ isSilent: true });
    t.after(() => peer.close());
    const transport = new CommandsServiceClientTransport({ socketPath: peer.socketPath, token: TOKEN });
    const closed = Promise.withResolvers<void>();
    let notifications = 0;
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport has a callback property, not EventTarget.
    transport.onclose = () => {
        notifications += 1;
        closed.resolve();
    };
    const startedAt = performance.now();
    await assert.rejects(transport.start(), /readiness timed out/u);
    assert.ok(performance.now() - startedAt >= COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS - 100);
    assert.equal(await didSettleWithin(closed.promise, 1000), true);
    assert.equal(peer.received.length, 1, "only the authentication frame was sent");
    await transport.close();
    assert.equal(notifications, 1);
});

test("explicit close settles a pending client handshake and rejects overlength tokens", async (t) => {
    const peer = await startPeer({ isSilent: true });
    t.after(() => peer.close());
    assert.throws(
        () => new CommandsServiceClientTransport({ socketPath: peer.socketPath, token: "x".repeat(COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH + 1) }),
        /bounded socket authentication token/u
    );
    const transport = new CommandsServiceClientTransport({ socketPath: peer.socketPath, token: TOKEN });
    const started = assert.rejects(transport.start(), /closed before readiness/u);
    assert.equal(await didObserve(() => peer.received.length === 1), true);
    await transport.close();
    await started;
    await assert.rejects(transport.send(PING), /not connected/u);
});

test("a service that is not running is named as such, whether its socket is gone or was left behind", async (t) => {
    const directory = createShortTemporaryDirectory("adcs-gone-", Buffer.byteLength(SOCKET_FILE));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const socketPath = path.join(directory, "commands.sock");
    const refused = async (code: string) => {
        const transport = new CommandsServiceClientTransport({ socketPath, token: TOKEN });
        await assert.rejects(transport.start(), (error: Error) => {
            assert.match(error.message, /Runtime Commands service is not running, so this request did not reach it/u);
            assert.ok(!error.message.includes(socketPath), "the private socket path stays private");
            assert.equal((error.cause as NodeJS.ErrnoException).code, code);
            return true;
        });
        await transport.close();
    };
    await refused("ENOENT");
    const owner = spawn(
        process.execPath,
        ["-e", `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("up"))`],
        {
            stdio: ["ignore", "pipe", "inherit"]
        }
    );
    await once(owner.stdout, "data");
    const exited = once(owner, "exit");
    owner.kill("SIGKILL");
    await exited;
    await refused("ECONNREFUSED");
});
