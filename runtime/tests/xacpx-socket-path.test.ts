import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { resolveXacpxOrchestrationSocketPath, resolveXacpxPublicSocketPath } from "../src/shared/xacpx-socket-path.ts";

const CANONICAL_SOCKET = path.join("/codex-home", "run", "xacpx-orchestration.sock");

test("a generation worker reaches the orchestration over its own private socket", () => {
    const workerSocket = path.join("/codex-home", "run", "router-ingress", "xacpx-src-abc.sock");
    const environment = {
        CODEX_HOME: "/codex-home",
        HOME: "/home/user",
        // The worker owns no canonical socket of its own.
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
        AUTODEV_WORKER_XACPX_SOCKET: workerSocket
    };
    assert.equal(resolveXacpxOrchestrationSocketPath(undefined, environment), workerSocket);
});

test("the ownership sentinel is never returned as a socket path", () => {
    const environment = { CODEX_HOME: "/codex-home", HOME: "/home/user", AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none" };
    assert.notEqual(resolveXacpxOrchestrationSocketPath(undefined, environment), "none");
    assert.notEqual(resolveXacpxPublicSocketPath(undefined, environment), "none");
    assert.equal(resolveXacpxOrchestrationSocketPath(undefined, environment), CANONICAL_SOCKET);
});

test("the public endpoint is the canonical socket even inside a generation worker", () => {
    const environment = {
        CODEX_HOME: "/codex-home",
        HOME: "/home/user",
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
        AUTODEV_WORKER_XACPX_SOCKET: path.join("/codex-home", "run", "router-ingress", "xacpx-src-abc.sock")
    };
    assert.equal(resolveXacpxPublicSocketPath(undefined, environment), CANONICAL_SOCKET);
});

test("an explicitly configured endpoint wins over the worker private socket", () => {
    const environment = {
        CODEX_HOME: "/codex-home",
        HOME: "/home/user",
        XACPX_ORCHESTRATION_SOCKET: "/explicit/xacpx.sock",
        AUTODEV_WORKER_XACPX_SOCKET: path.join("/codex-home", "run", "router-ingress", "xacpx-src-abc.sock")
    };
    assert.equal(resolveXacpxOrchestrationSocketPath(undefined, environment), "/explicit/xacpx.sock");
    assert.equal(resolveXacpxPublicSocketPath(undefined, environment), "/explicit/xacpx.sock");
});

test("an empty worker socket leaves the canonical endpoint in place", () => {
    const environment = {
        CODEX_HOME: "/codex-home",
        HOME: "/home/user",
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
        AUTODEV_WORKER_XACPX_SOCKET: ""
    };
    assert.equal(resolveXacpxOrchestrationSocketPath(undefined, environment), CANONICAL_SOCKET);
});
