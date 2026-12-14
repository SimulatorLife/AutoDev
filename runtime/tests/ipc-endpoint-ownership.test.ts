import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import test from "node:test";

import { isIpcEndpointListening, listenOnOwnedIpcEndpoint } from "../src/shared/unix-socket-ownership.ts";

test(
    "a Windows IPC fixture binds, answers readiness probes, and closes cleanly",
    {
        skip: process.platform !== "win32"
    },
    async () => {
        const socketPath = String.raw`\\.\pipe\autodev-xacpx-fixture-` + randomUUID();
        const server = createServer((socket) => socket.end());
        const close = await listenOnOwnedIpcEndpoint(server, socketPath);

        try {
            assert.equal(await isIpcEndpointListening(socketPath, 1000), true);
        } finally {
            await close();
        }

        assert.equal(server.listening, false);
        assert.equal(await isIpcEndpointListening(socketPath, 1000), false);
    }
);
