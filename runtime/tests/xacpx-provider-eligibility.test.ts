import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { roleEligibilitySnapshotSchema } from "@simulatorlife/autodev-core";

import { chatgptSupergatewayEnvironment } from "../src/config/render-chatgpt-supergateway.ts";
import { resolveMcpCommand } from "../src/mcp/launcher.ts";
import { roleContract } from "../src/shared/execution-contract.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { isReadOnlyXacpxRpc, orchestrationCoordinatorSession } from "../src/shared/xacpx-coordinator-session.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { withXacpxLaunchEnvironment } from "../src/xacpx/mcp-launch-environment.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { createSeededRoutingPolicy, rpcOk, sendIpc } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

test(
    "registered cross-project orchestrators read the canonical child allocation verdict without reserving or mutating",
    { timeout: 30_000 },
    async () => {
        const root = realpathSync(createShortTemporaryDirectory("adpe-", DAEMON_SOCKET_RESERVED_BYTES));
        const workspace = path.join(root, "project");
        const codexHome = path.join(root, ".codex");
        mkdirSync(workspace);
        mkdirSync(codexHome);
        const socketPath = path.join(root, "ipc.sock");
        const coordinatorSession = "native-eligibility-coordinator";
        const policy = createSeededRoutingPolicy();
        // A disabled candidate should have exactly the same decision that a
        // real allocation sees. The lookup must not invent a separate policy.
        policy.setProviderAssignment("claude", "subagent", { priority: "disabled", model: null });
        const manager = new XacpxSessionManager({ policy });
        const before = structuredClone(policy.config);
        const ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            manager,
            authorizedWorkspaceRoot: workspace,
            repositoryRoot: REPO_ROOT,
            coordinatorJournalDirectory: path.join(root, "journal")
        });
        const client = new Client({ name: "native-eligibility-test", version: "1.0.0" });
        const role = "explorer";
        try {
            const request = { coordinatorSession, role };
            assert.equal(orchestrationCoordinatorSession("provider.eligibility", request), coordinatorSession);
            assert.equal(isReadOnlyXacpxRpc("provider.eligibility"), true);
            assert.equal(isReadOnlyXacpxRpc("provider.update"), false);
            assert.ok(roleContract("orchestrator").mcp.includes("xacpx"));
            assert.ok(!roleContract("worker").mcp.includes("xacpx"));
            const unregistered = await sendIpc(socketPath, "provider.eligibility", request);
            assert.equal(unregistered.ok, false);
            assert.equal(unregistered.error?.code, "ORCHESTRATION_INVALID_REQUEST");

            const environment = {
                ...chatgptSupergatewayEnvironment(
                    { home: root, codexHome, repositoryRoot: REPO_ROOT },
                    workspace,
                    process.execPath,
                    process.env.PATH ?? ""
                ),
                XACPX_ORCHESTRATION_SOCKET: socketPath,
                AUTODEV_XACPX_WORKSPACE: workspace,
                AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession
            };
            await withXacpxLaunchEnvironment(workspace, environment, [role], async (projected) => {
                const command = resolveMcpCommand("xacpx", projected);
                const transport = new StdioClientTransport({
                    command: command.binary,
                    args: command.args,
                    env: Object.fromEntries(Object.entries(projected).filter((entry): entry is [string, string] => entry[1] !== undefined)),
                    cwd: workspace,
                    stderr: "pipe"
                });
                try {
                    await client.connect(transport, { timeout: 10_000 });
                    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
                    const eligibility = tools.get("provider_eligibility");
                    assert.ok(eligibility, "the pinned native frontend advertises the bounded read-only tool");
                    assert.deepEqual(eligibility.inputSchema.required, ["role"]);
                    assert.deepEqual(Object.keys(eligibility.inputSchema.properties ?? {}), ["role"]);
                    assert.ok(!tools.has("update-provider-routing"));

                    const result = await client.callTool({ name: "provider_eligibility", arguments: { role } });
                    assert.notEqual(result.isError, true);
                    const content = roleEligibilitySnapshotSchema.parse(result.structuredContent);
                    assert.deepEqual(content.candidates, policy.allocationRoleVerdict(role).candidates);
                    assert.equal(content.role, role);
                    assert.equal(content.tier, "subagent");
                    assert.equal(content.capacityAvailable, await policy.hasEligibleRoleCapacity(role, coordinatorSession));
                    assert.deepEqual(
                        new Set(Object.keys(content)),
                        new Set(["candidates", "capacityAvailable", "observedAt", "role", "roleEnabled", "tier"])
                    );
                    assert.equal(
                        policy.allocationRoleVerdict(role).candidates.find((candidate) => candidate.provider === "claude")?.status,
                        "excluded"
                    );

                    // Neither a root-only role nor a foreign coordinator/workspace
                    // can be nominated from the native tool's strict call schema.
                    const invalidRole = await client.callTool({ name: "provider_eligibility", arguments: { role: "orchestrator" } });
                    assert.equal(invalidRole.isError, true);
                    await assert.rejects(
                        client.callTool({ name: "provider_eligibility", arguments: { role, coordinatorSession: "other" } }),
                        /Unrecognized key/u
                    );
                    const rejectedUpdate = await sendIpc(socketPath, "provider.update", { coordinatorSession });
                    assert.equal(rejectedUpdate.ok, false);
                    assert.match(rejectedUpdate.error?.message ?? "", /AutoDev repository coordinator/u);
                    assert.deepEqual(await rpcOk(socketPath, "task.list", { filter: { coordinatorSession } }), []);
                    assert.deepEqual(manager.listPinnedSessions(), []);
                    assert.deepEqual(policy.config, before);
                } finally {
                    await client.close();
                    await transport.close();
                }
            });
        } finally {
            await ipc.close();
            await manager.closeAllSessions();
            rmSync(root, { recursive: true, force: true });
        }
    }
);
