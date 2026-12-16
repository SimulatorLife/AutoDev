import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
    isWindowsNamedPipePath,
    resolveXacpxOrchestrationSocketPath,
    resolveXacpxPublicSocketPath,
    resolveXacpxWorkerSocketPath
} from "../src/shared/xacpx-socket-path.ts";

const CANONICAL_SOCKET = path.join("/codex-home", "run", "xacpx-orchestration.sock");
function assertDefaultEndpoint(endpoint: string): void {
    assert.equal(isWindowsNamedPipePath(endpoint), false);
    if (process.platform === "win32") {
        assert.ok(endpoint.endsWith("xacpx-orchestration.sock"));
    } else {
        assert.equal(endpoint, CANONICAL_SOCKET);
    }
}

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
    const orchestrationEndpoint = resolveXacpxOrchestrationSocketPath(undefined, environment);
    const publicEndpoint = resolveXacpxPublicSocketPath(undefined, environment);
    assert.notEqual(orchestrationEndpoint, "none");
    assert.notEqual(publicEndpoint, "none");
    assert.equal(orchestrationEndpoint, publicEndpoint);
    assertDefaultEndpoint(orchestrationEndpoint);
});

test("the Windows default stays off named pipes until a secure ACL API is available", () => {
    if (process.platform !== "win32") {
        return;
    }

    const codexHome = process.platform === "win32" ? String.raw`C:\Users\runner\.codex` : "/codex-home";
    const environment = { CODEX_HOME: codexHome, HOME: "/home/user" };
    const endpoint = resolveXacpxOrchestrationSocketPath(undefined, environment);

    assert.equal(isWindowsNamedPipePath(endpoint), false);
    assert.ok(endpoint.endsWith("xacpx-orchestration.sock"));
    assert.equal(resolveXacpxOrchestrationSocketPath(undefined, environment), endpoint);
    assert.equal(resolveXacpxPublicSocketPath(undefined, environment), endpoint);
    assert.notEqual(
        resolveXacpxOrchestrationSocketPath(undefined, {
            ...environment,
            CODEX_HOME: path.join(codexHome, "another-home")
        }),
        endpoint
    );
});

test("the public endpoint is the canonical socket even inside a generation worker", () => {
    const environment = {
        CODEX_HOME: "/codex-home",
        HOME: "/home/user",
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
        AUTODEV_WORKER_XACPX_SOCKET: path.join("/codex-home", "run", "router-ingress", "xacpx-src-abc.sock")
    };
    const endpoint = resolveXacpxPublicSocketPath(undefined, environment);
    assert.notEqual(endpoint, environment.AUTODEV_WORKER_XACPX_SOCKET);
    assertDefaultEndpoint(endpoint);
});

test("generation workers retain Unix sockets while Windows supervisor paths remain filesystem based", () => {
    const unixControlSocket = path.join("/codex-home", "run", "control.sock");
    const unixWorkerSocket = resolveXacpxWorkerSocketPath(unixControlSocket, "generation-a", "darwin");
    assert.equal(unixWorkerSocket, path.join(path.dirname(unixControlSocket), "xacpx-generation-a.sock"));

    const windowsControlSocket = String.raw`C:\codex-home\run\control.sock`;
    const windowsWorkerSocket = resolveXacpxWorkerSocketPath(windowsControlSocket, "generation-a", "win32");
    assert.equal(windowsWorkerSocket, path.win32.join(path.win32.dirname(windowsControlSocket), "xacpx-generation-a.sock"));
    assert.equal(isWindowsNamedPipePath(windowsWorkerSocket, "win32"), false);
    assert.equal(isWindowsNamedPipePath(String.raw`\\?\pipe\autodev-xacpx-test`, "win32"), true);
    assert.equal(isWindowsNamedPipePath(String.raw`\\.\PIPE\autodev-xacpx-test`, "win32"), true);
});

test("a generation worker uses its assigned socket when a public endpoint is inherited", () => {
    const workerSocket = path.join("/codex-home", "run", "router-ingress", "xacpx-src-abc.sock");
    const environment = {
        CODEX_HOME: "/codex-home",
        HOME: "/home/user",
        XACPX_ORCHESTRATION_SOCKET: "/explicit/xacpx.sock",
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
        AUTODEV_WORKER_XACPX_SOCKET: workerSocket
    };
    assert.equal(resolveXacpxOrchestrationSocketPath(undefined, environment), workerSocket);
    assert.equal(resolveXacpxPublicSocketPath(undefined, environment), "/explicit/xacpx.sock");

    const publicProcessEnvironment = { ...environment, AUTODEV_WORKER_XACPX_SOCKET: "" };
    assert.equal(resolveXacpxOrchestrationSocketPath(undefined, publicProcessEnvironment), "/explicit/xacpx.sock");
});

test("an empty worker socket leaves the canonical endpoint in place", () => {
    const environment = {
        CODEX_HOME: "/codex-home",
        HOME: "/home/user",
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
        AUTODEV_WORKER_XACPX_SOCKET: ""
    };
    assertDefaultEndpoint(resolveXacpxOrchestrationSocketPath(undefined, environment));
});
