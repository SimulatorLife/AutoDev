import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { chatgptSupergatewayEnvironment } from "../src/config/render-chatgpt-supergateway.ts";
import { externalMcpBackend } from "../src/mcp/chatgpt-filesystem-sandbox.ts";
import { runtimeModules } from "../src/platform/install-materializer.ts";
import { withXacpxDiscoveryProbe } from "../src/router/xacpx-discovery.ts";
import { probeEmptyXacpxPeerList } from "../src/shared/xacpx-peer-listing.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

test("peer discovery distinguishes unsupported RPC, failed calls and isolation failures", async () => {
    const content = [{ type: "text" as const, text: "fixture" }];
    const probe = (result: Awaited<ReturnType<Client["callTool"]>>) => probeEmptyXacpxPeerList({ callTool: async () => result }, 100);
    assert.equal(await probe({ content, structuredContent: { requests: [] } }), "ok");
    assert.equal(await probe({ content, structuredContent: { requests: [{}] } }), "unexpected-requests");
    assert.equal(await probe({ content }), "invalid-result");
    assert.equal(await probe({ content, isError: true }), "tool-error");
    assert.equal(
        await probe({
            content: [
                {
                    type: "text",
                    text: "Unsupported XACPX orchestration RPC method: peer.list"
                }
            ],
            isError: true
        }),
        "unsupported-rpc"
    );
    assert.equal(
        await probeEmptyXacpxPeerList(
            {
                callTool: async () => {
                    throw new Error("private upstream failure");
                }
            },
            100
        ),
        "call-failed"
    );
    assert.equal(
        await probeEmptyXacpxPeerList(
            {
                callTool: async (request) => {
                    assert.equal(request.name, "peer_list");
                    assert.deepEqual(request._meta, { grant: "fixture-grant" });
                    return { content, structuredContent: { requests: [] } };
                }
            },
            100,
            () => ({ grant: "fixture-grant" })
        ),
        "ok"
    );
});

test("[host] isolated XACPX discovery lists real vendor tools without altering live configuration", { timeout: 30_000 }, async () => {
    const home = mkdtempSync(path.join(tmpdir(), "xacpx-discovery-test-"));
    const codexHome = path.join(home, ".codex");
    const workspace = path.join(home, "workspace");
    const liveDirectory = path.join(codexHome, "run", "xacpx");
    mkdirSync(liveDirectory, { recursive: true });
    mkdirSync(workspace);
    const environment = chatgptSupergatewayEnvironment(
        { home, codexHome, repositoryRoot },
        workspace,
        process.execPath,
        process.env.PATH ?? "/usr/bin:/bin"
    );
    const liveConfig = path.join(liveDirectory, "config.json");
    const liveState = path.join(liveDirectory, "state.json");
    // Simulate a stale inherited vendor config/state from a previous install.
    const staleEnvironment = {
        ...environment,
        XACPX_CONFIG: liveConfig,
        XACPX_STATE: liveState
    };
    writeFileSync(liveConfig, "live config sentinel");
    writeFileSync(liveState, "live state sentinel");
    let probeDirectory = "";
    try {
        await withXacpxDiscoveryProbe(workspace, repositoryRoot, staleEnvironment, async (probe) => {
            probeDirectory = path.dirname(probe.XACPX_ORCHESTRATION_SOCKET!);
            assert.equal(statSync(probeDirectory).mode & 0o777, 0o700);
            assert.notEqual(probe.XACPX_ORCHESTRATION_SOCKET, environment.XACPX_ORCHESTRATION_SOCKET);
            const backend =
                process.platform === "darwin"
                    ? externalMcpBackend("xacpx", repositoryRoot, workspace, process.execPath, home, codexHome, { role: "orchestrator" })
                    : {
                          command: process.execPath,
                          args: [path.join(repositoryRoot, "runtime/src/mcp/launcher.ts"), "xacpx"]
                      };
            const client = new Client({
                name: "xacpx-discovery-regression",
                version: "1.0.0"
            });
            const transport = new StdioClientTransport({
                ...backend,
                env: probe,
                cwd: workspace,
                stderr: "pipe"
            });
            try {
                await client.connect(transport, { timeout: 20_000 });
                const listed = new Set((await client.listTools()).tools.map((tool) => tool.name));
                for (const tool of [
                    "delegate_request",
                    "delegate_batch",
                    "task_get",
                    "task_list",
                    "task_watch",
                    "agent_list",
                    "peer_delegate",
                    "peer_approve",
                    "peer_watch",
                    "peer_confirm",
                    "peer_cancel",
                    "peer_list",
                    "peer_get"
                ]) {
                    assert.ok(listed.has(tool), tool);
                }
                // Match installer ordering: qualify peer RPC before any task call.
                assert.equal(await probeEmptyXacpxPeerList(client, 20_000), "ok");
                // Exercise the real vendor tool dispatcher, not only the listing.
                const list = await client.callTool({
                    name: "task_list",
                    arguments: {}
                });
                assert.notEqual(list.isError, true);
                assert.deepEqual(list.structuredContent, { tasks: [] });
                const missing = await client.callTool({
                    name: "task_get",
                    arguments: { taskId: "missing-fixture-task" }
                });
                assert.notEqual(missing.isError, true);
                assert.deepEqual(missing.structuredContent, { task: null });
                const peerList = await client.callTool({
                    name: "peer_list",
                    arguments: {}
                });
                assert.notEqual(peerList.isError, true);
                assert.deepEqual(peerList.structuredContent, { requests: [] });
                const missingPeer = await client.callTool({
                    name: "peer_get",
                    arguments: { requestId: "missing-fixture-peer" }
                });
                assert.equal(missingPeer.isError, true);
                const missingPeerText = Array.isArray(missingPeer.content)
                    ? missingPeer.content
                          .map((item) => (item && typeof item === "object" && "text" in item && typeof item.text === "string" ? item.text : ""))
                          .join("\n")
                    : JSON.stringify(missingPeer);
                assert.match(missingPeerText, /peer request "missing-fixture-peer" not found/u);
                const deniedPeer = await client.callTool({
                    name: "peer_delegate",
                    arguments: {
                        targetAlias: "child-explorer-1",
                        task: "Reply PONG"
                    }
                });
                assert.equal(deniedPeer.isError, true);
                assert.match(JSON.stringify(deniedPeer), /discovery coordinator cannot execute agent operations/u);
                const denied = await client.callTool({
                    name: "delegate_request",
                    arguments: {
                        targetAgent: "explorer",
                        task: "Reply PONG",
                        workingDirectory: workspace
                    }
                });
                assert.equal(denied.isError, true);
                assert.match(JSON.stringify(denied), /discovery coordinator cannot execute agent operations/u);
            } finally {
                await Promise.allSettled([client.close(), transport.close()]);
            }
        });
        assert.ok(probeDirectory);
        assert.equal(existsSync(probeDirectory), false);
        assert.equal(readFileSync(liveConfig, "utf8"), "live config sentinel");
        assert.equal(readFileSync(liveState, "utf8"), "live state sentinel");

        await assert.rejects(
            withXacpxDiscoveryProbe(workspace, repositoryRoot, environment, (probe) => {
                probeDirectory = path.dirname(probe.XACPX_ORCHESTRATION_SOCKET!);
                return Promise.reject(new Error("fixture discovery failure"));
            }),
            /fixture discovery failure/u
        );
        assert.equal(existsSync(probeDirectory), false);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("gateway entrypoint imports cleanly without providers.jsonc while retaining discovery closure", () => {
    const emptyRoot = mkdtempSync(path.join(tmpdir(), "xacpx-discovery-import-"));
    try {
        const result = spawnSync(
            process.execPath,
            ["--input-type=module", "-e", `await import(${JSON.stringify(path.join(repositoryRoot, "runtime/src/cli/mcp-gateway-service.ts"))});`],
            {
                cwd: emptyRoot,
                env: {
                    ...process.env,
                    AUTODEV_REPO_ROOT: emptyRoot,
                    CODEX_HOME: path.join(emptyRoot, ".codex"),
                    HOME: emptyRoot
                },
                encoding: "utf8",
                timeout: 15_000
            }
        );
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
    } finally {
        rmSync(emptyRoot, { recursive: true, force: true });
    }

    const modules = new Set(runtimeModules(repositoryRoot));
    assert.equal(modules.has("runtime/src/control-api/model-catalog.ts"), true);
    assert.equal(modules.has("runtime/src/control-api/provider-catalog.ts"), true);
    assert.equal(modules.has("runtime/src/xacpx/discovery-probe.ts"), true);
});
