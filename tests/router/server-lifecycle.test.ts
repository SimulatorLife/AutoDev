import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import test from "node:test";

import { CONTROL_API_CONTRACT, CONTROL_API_CONTRACT_OPERATION_NAME, CONTROL_API_OPERATIONS_PATH } from "@simulatorlife/autodev-core";
import { getDefaultPlaytestRunControl } from "@simulatorlife/autodev-runtime/playtesting";

const CONTRACT_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONTRACT_OPERATION_NAME}`;

test("control-only listener exposes only authenticated Control API routes", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = "control-listener-test-token-0123456789abcdef";
    process.env.AUTODEV_CONTROL_VIEWERS = "control-viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "";
    const { createControlApiServer } = await import("@simulatorlife/autodev-runtime/router/server-api");
    const server = createControlApiServer();
    try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const baseUrl = `http://127.0.0.1:${address.port}`;
        const rejected = await fetch(`${baseUrl}${CONTRACT_OPERATION_PATH}`);
        assert.equal(rejected.status, 401);
        const allowed = await fetch(`${baseUrl}${CONTRACT_OPERATION_PATH}`, {
            headers: {
                authorization: "Bearer control-listener-test-token-0123456789abcdef",
                "x-autodev-actor": "control-viewer"
            }
        });
        assert.equal(allowed.status, 200);
        const body = (await allowed.json()) as {
            readonly ok?: boolean;
            readonly data?: { readonly schema?: string; readonly version?: number };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data?.schema, CONTROL_API_CONTRACT.schema);
        assert.equal(body.data?.version, CONTROL_API_CONTRACT.version);
        const nonControl = await fetch(`${baseUrl}/v1/responses`);
        assert.equal(nonControl.status, 404);
    } finally {
        if (server.listening) {
            const closed = once(server, "close");
            server.close();
            await closed;
        }
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previousViewers;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }
});

test("OpenLIT mode starts a separate listener that cannot serve model routes", async () => {
    const prior = {
        host: process.env.AUTODEV_CONTROL_API_LISTEN_HOST,
        port: process.env.AUTODEV_CONTROL_API_LISTEN_PORT,
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS
    };
    const reservation = createServer();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const reservationAddress = reservation.address();
    assert.ok(reservationAddress && typeof reservationAddress === "object");
    const controlPort = reservationAddress.port;
    await new Promise<void>((resolve, reject) => {
        reservation.close((error) => (error ? reject(error) : resolve()));
    });

    process.env.AUTODEV_CONTROL_API_LISTEN_HOST = "127.0.0.1";
    process.env.AUTODEV_CONTROL_API_LISTEN_PORT = String(controlPort);
    process.env.AUTODEV_CONTROL_API_TOKEN = "integrated-control-listener-token-0123456789";
    process.env.AUTODEV_CONTROL_VIEWERS = "control-viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "";
    let server: Server | undefined;
    try {
        const { startRouterServer } = await import("@simulatorlife/autodev-runtime/router/server-api");
        server = startRouterServer({ port: 0, host: "127.0.0.1" });
        await once(server, "listening");

        const baseUrl = `http://127.0.0.1:${controlPort}`;
        const authorized = await fetch(`${baseUrl}${CONTRACT_OPERATION_PATH}`, {
            headers: {
                authorization: "Bearer integrated-control-listener-token-0123456789",
                "x-autodev-actor": "control-viewer"
            }
        });
        assert.equal(authorized.status, 200);
        const body = (await authorized.json()) as {
            readonly ok?: boolean;
            readonly data?: { readonly schema?: string };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data?.schema, CONTROL_API_CONTRACT.schema);
        const excluded = await fetch(`${baseUrl}/v1/responses`);
        assert.equal(excluded.status, 404);
    } finally {
        if (server?.listening) {
            const closed = once(server, "close");
            server.close();
            await closed;
        }
        const previousEnvironmentValues = {
            AUTODEV_CONTROL_API_LISTEN_HOST: prior.host,
            AUTODEV_CONTROL_API_LISTEN_PORT: prior.port,
            AUTODEV_CONTROL_API_TOKEN: prior.token,
            AUTODEV_CONTROL_VIEWERS: prior.viewers,
            AUTODEV_CONTROL_OPERATORS: prior.operators
        };
        for (const [key, value] of Object.entries(previousEnvironmentValues)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

test("router listener close shuts down the shared Playtest run owner exactly once", async () => {
    const { startRouterServer } = await import("@simulatorlife/autodev-runtime/router/server-api");
    const owner = getDefaultPlaytestRunControl();
    const originalShutdown = owner.shutdown;
    let shutdownCount = 0;
    owner.shutdown = async () => {
        shutdownCount += 1;
    };
    let server: Server | undefined;
    try {
        server = startRouterServer({ port: 0, host: "127.0.0.1" });
        await once(server, "listening");
        const closed = once(server, "close");
        server.close();
        await closed;
        for (let attempt = 0; attempt < 50; attempt += 1) {
            if (shutdownCount > 0) break;
            await new Promise((resolve) => setTimeout(resolve, 1));
        }
        assert.equal(shutdownCount, 1);
    } finally {
        owner.shutdown = originalShutdown;
        if (server?.listening) {
            const closed = once(server, "close");
            server.close();
            await closed;
        }
    }
});

test("router server removes its process handlers with the listener", async () => {
    const processEvents = ["uncaughtException", "unhandledRejection", "SIGINT", "SIGTERM"] as const;
    const listenerCounts = new Map(processEvents.map((event) => [event, process.listenerCount(event)]));
    let server: Server | undefined;

    try {
        const { startRouterServer } = await import("@simulatorlife/autodev-runtime/router/server-api");
        server = startRouterServer({ port: 0, host: "127.0.0.1" });
        await once(server, "listening");

        const closed = once(server, "close");
        server.close();
        await closed;
        for (const event of processEvents) assert.equal(process.listenerCount(event), listenerCounts.get(event));
    } finally {
        if (server?.listening) {
            const closed = once(server, "close");
            server.close();
            await closed;
        }
    }
});

test("router server logs actual bound ephemeral ports and IPv6-bracketed origins", async () => {
    const prior = {
        host: process.env.AUTODEV_CONTROL_API_LISTEN_HOST,
        port: process.env.AUTODEV_CONTROL_API_LISTEN_PORT,
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS
    };
    const captured: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
        captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
    }) as typeof process.stderr.write;

    let server: Server | undefined;
    try {
        process.env.AUTODEV_CONTROL_API_LISTEN_HOST = "127.0.0.1";
        process.env.AUTODEV_CONTROL_API_LISTEN_PORT = "0";
        process.env.AUTODEV_CONTROL_API_TOKEN = "ephemeral-control-log-token-0123456789";
        process.env.AUTODEV_CONTROL_VIEWERS = "control-viewer";
        process.env.AUTODEV_CONTROL_OPERATORS = "";

        const { startRouterServer } = await import("@simulatorlife/autodev-runtime/router/server-api");
        server = startRouterServer({ port: 0, host: "::1" });
        await once(server, "listening");
        const bound = server.address();
        assert.ok(bound && typeof bound !== "string" && bound.port > 0);

        for (let attempt = 0; attempt < 50; attempt += 1) {
            const output = captured.join("");
            if (output.includes("Codex model router listening at ") && output.includes("AutoDev Control API listening at ")) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }

        const output = captured.join("");
        assert.match(output, new RegExp(String.raw`Codex model router listening at http://\[::1\]:${bound.port}\b`, "u"));
        assert.match(output, /AutoDev Control API listening at http:\/\/127\.0\.0\.1:[1-9]\d*/u);
        assert.doesNotMatch(output, /listening at http:\/\/[^\s]+:0\b/u);
    } finally {
        process.stderr.write = originalWrite;
        if (server?.listening) {
            const closed = once(server, "close");
            server.close();
            await closed;
        }
        const previousEnvironmentValues = {
            AUTODEV_CONTROL_API_LISTEN_HOST: prior.host,
            AUTODEV_CONTROL_API_LISTEN_PORT: prior.port,
            AUTODEV_CONTROL_API_TOKEN: prior.token,
            AUTODEV_CONTROL_VIEWERS: prior.viewers,
            AUTODEV_CONTROL_OPERATORS: prior.operators
        };
        for (const [key, value] of Object.entries(previousEnvironmentValues)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

test("fatal worker exit waits for the stopped periodic reader and leaves no live listener", async () => {
    const { startRouterServer } = await import("@simulatorlife/autodev-runtime/router/server-api");
    const initial = new Map((["uncaughtException", "SIGINT", "SIGTERM"] as const).map((event) => [event, new Set<object>(process.listeners(event))]));
    const started = Promise.withResolvers<void>();
    const firstOutcome = Promise.withResolvers<"waiting" | "exited">();
    const release = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<number>();
    let stops = 0;
    let exitCalls = 0;
    const server = startRouterServer({
        port: 0,
        host: "127.0.0.1",
        periodicReads: {
            start: () => started.resolve(),
            stop: () => {
                stops += 1;
            },
            settled: async () => {
                firstOutcome.resolve("waiting");
                await release.promise;
            }
        },
        exit: (code) => {
            exitCalls += 1;
            firstOutcome.resolve("exited");
            exited.resolve(code);
        }
    });
    try {
        await started.promise;
        const listener = process.listeners("uncaughtException").find((candidate) => !initial.get("uncaughtException")?.has(candidate));
        assert.ok(listener);
        (listener as (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void)(
            new Error("synthetic fatal worker failure"),
            "uncaughtException"
        );
        const first = await firstOutcome.promise;
        assert.equal(first, "waiting", "fatal exit must give the actual read owner its cleanup budget");
        assert.equal(stops, 1);
        const signal = process.listeners("SIGTERM").find((candidate) => !initial.get("SIGTERM")?.has(candidate));
        assert.ok(signal);
        signal("SIGTERM");
        (listener as (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void)(new Error("duplicate fatal"), "uncaughtException");
        release.resolve();
        assert.equal(await exited.promise, 1);
        assert.equal(exitCalls, 1);
        assert.equal(stops, 1);
        assert.equal(server.listening, false);
        for (const [event, handlers] of initial) assert.deepEqual(new Set(process.listeners(event)), handlers);
    } finally {
        release.resolve();
        if (server.listening) {
            const closed = once(server, "close");
            server.close();
            await closed;
        }
        for (const event of ["SIGINT", "SIGTERM"] as const) {
            for (const listener of process.listeners(event)) {
                if (!initial.get(event)?.has(listener)) process.off(event, listener);
            }
        }
    }
});
