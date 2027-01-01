import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { controlApiRoutingResponseSchema, controlApiRuntimeResponseSchema, isRecord } from "@simulatorlife/autodev-core";

import { readControlApiRoutingView } from "../src/control-api/routing-view.ts";
import { readRouterRuntimeStatus } from "../src/control-api/runtime-status.ts";
import { ManagedTransportReadiness } from "../src/router/managed-transport-readiness.ts";
import { ROUTER_INSTANCE_ID } from "../src/router/proxy.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { PROVIDER_ROUTING_VIEW_RPC_METHOD, RUNTIME_STATUS_RPC_METHOD } from "../src/shared/router-view-rpc.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { requestXacpxOrchestration } from "../src/xacpx/orchestration-client.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { localIpcEndpoint } from "./support/ipc-endpoint.ts";
import { createScriptedAcpManager } from "./support/xacpx-ipc.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const exec = promisify(execFile);

test("real CLI and MCP subprocesses read the live Router's routing and status and fail closed when offline", { timeout: 60_000 }, async () => {
    const directory = createShortTemporaryDirectory("routing-view-", DAEMON_SOCKET_RESERVED_BYTES);
    const otherWorkspace = await mkdtemp(path.join(tmpdir(), "routing-other-"));
    const socketPath = localIpcEndpoint(directory, "routing.sock");
    const provider = "opencli-chatgpt";
    const model = "opencli-chatgpt-balanced";
    let now = Date.now();
    let isReady = true;
    ROUTING_POLICY.setManagedTransportReadiness(
        new ManagedTransportReadiness(
            async () =>
                Response.json(
                    isReady
                        ? { provider: "opencli", status: "ok" }
                        : { provider: "opencli", status: "unhealthy", error: "Browser Bridge no-extension." },
                    { status: isReady ? 200 : 503 }
                ),
            () => now
        )
    );
    ROUTING_POLICY.setDiscoveredProviderModels(provider, [{ id: model, displayName: "Balanced", routeability: { status: "supported" } }], {
        status: "observed"
    });
    ROUTING_POLICY.setProviderAssignment(provider, "subagent", { priority: 1, model });
    const manager = createScriptedAcpManager(async () => {
        throw new Error("routing reads must never launch a turn");
    });
    const server = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        manager,
        // The Router journals its coordinators, and then serves only registered ones.
        coordinatorJournalDirectory: path.join(directory, "coordinators"),
        readRoutingView: () => readControlApiRoutingView(Date.now()),
        readRuntimeStatus: () => readRouterRuntimeStatus({ CODEX_HOME: directory })
    });
    const environment: NodeJS.ProcessEnv = { ...process.env, XACPX_ORCHESTRATION_SOCKET: socketPath, AUTODEV_REPO_ROOT: REPOSITORY_ROOT };
    for (const key of ["AUTODEV_AGENT_ROLE", "AUTODEV_MCP_WORKSPACE", "AUTODEV_INTERNAL_REPO_ROOT", "AUTODEV_XACPX_COORDINATOR_SESSION"])
        delete environment[key];
    const cli = (...operation: readonly string[]) =>
        exec(process.execPath, [path.join(REPOSITORY_ROOT, "runtime/src/cli/autodev.ts"), "operations", ...operation, "--json"], {
            cwd: REPOSITORY_ROOT,
            env: environment,
            timeout: 20_000
        });
    function resultData(text: string): unknown {
        const envelope = JSON.parse(text);
        return envelope.ok === true ? envelope.data : envelope;
    }
    const routingResult = (text: string) => controlApiRoutingResponseSchema.parse(resultData(text));
    const candidate = (routing: ReturnType<typeof routingResult>) =>
        routing.allocation.find((row) => row.role === "worker")?.candidates.find((row) => row.provider === provider);
    const mcpEnvironment = {
        ...environment,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "routing-mcp-fixture"
    };
    const client = new Client({ name: "routing-view-subprocess", version: "1.0.0" });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(REPOSITORY_ROOT, "runtime/src/mcp/autodev-main.ts")],
        cwd: REPOSITORY_ROOT,
        env: Object.fromEntries(Object.entries(mcpEnvironment).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
        stderr: "pipe"
    });
    try {
        const healthy = routingResult((await cli("get-routing")).stdout);
        assert.equal(candidate(healthy)?.model, model);
        assert.notEqual(candidate(healthy)?.status, "excluded");
        assert.deepEqual(healthy, await readControlApiRoutingView(Date.now()));
        const status = controlApiRuntimeResponseSchema.parse(resultData((await cli("get-runtime-status")).stdout));
        assert.equal(status.routerInstanceId, ROUTER_INSTANCE_ID, "the command reports the Router's status, not its own process");
        const refresh = resultData((await cli("get-usage", "--scope", "active-sessions-refresh")).stdout);
        assert.equal(isRecord(refresh) && refresh.status, "ok");
        await client.connect(transport, { timeout: 20_000 });
        isReady = false;
        now += 5000;
        const offlineTransport = routingResult((await cli("get-routing")).stdout);
        assert.equal(candidate(offlineTransport)?.reason, "candidate_unavailable");
        assert.equal(candidate(offlineTransport)?.detail, "Browser Bridge no-extension.");
        const mcp = await client.callTool({ name: "get-routing", arguments: {} });
        assert.notEqual(mcp.isError, true);
        const content = Array.isArray(mcp.content)
            ? mcp.content.find((item) => typeof item === "object" && item !== null && "type" in item && item.type === "text")
            : undefined;
        assert.ok(content && "text" in content && typeof content.text === "string");
        assert.deepEqual(routingResult(content.text), offlineTransport);

        await requestXacpxOrchestration(socketPath, "coordinator.register_external", {
            coordinatorSession: "wrong-project",
            workspace: otherWorkspace
        });
        for (const method of [PROVIDER_ROUTING_VIEW_RPC_METHOD, RUNTIME_STATUS_RPC_METHOD]) {
            await assert.rejects(
                requestXacpxOrchestration(socketPath, method, { coordinatorSession: "wrong-project" }),
                /AutoDev repository orchestrator/u
            );
        }
        await client.close();
        await server.close();
        await assert.rejects(cli("get-runtime-status"), (error: unknown) => {
            assert.ok(error instanceof Error && "stdout" in error && typeof error.stdout === "string");
            assert.match(error.stdout, /autodev_control_api_runtime_unavailable/u);
            return true;
        });
        const offlineRefresh = resultData((await cli("get-usage", "--scope", "active-sessions-refresh")).stdout);
        assert.equal(isRecord(offlineRefresh) && offlineRefresh.failureCode, "autodev_control_api_runtime_unavailable");
        await assert.rejects(cli("get-routing"), (error: unknown) => {
            assert.ok(error instanceof Error && "stdout" in error && typeof error.stdout === "string");
            assert.match(error.stdout, /autodev_control_api_routing_unavailable/u);
            assert.doesNotMatch(error.stdout, /no discovered models available/u);
            return true;
        });
    } finally {
        try {
            await client.close();
        } catch {
            // The subprocess may already have exited.
        }
        await server.close();
        await manager.closeAllSessions();
        ROUTING_POLICY.setManagedTransportReadiness(null);
        await rm(directory, { recursive: true, force: true });
        await rm(otherWorkspace, { recursive: true, force: true });
    }
});
