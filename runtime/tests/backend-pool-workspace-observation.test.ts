import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { agentActivity } from "../src/agents/agent-activity.ts";
import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { createChatgptSessionObserver } from "../src/mcp/chatgpt-session-observation.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { WORKSPACE_CONTROL_TOOLS } from "../src/mcp/workspace-control.ts";
import { RouterEventRecorder, setDefaultRouterEventRecorder } from "../src/router/events.ts";
import { didHandleObservationRoute } from "../src/router/observation-routes.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import { NATIVE_SESSION_EVENTS_PATH, nativeSessionIdentity, type NativeSessionObservation } from "../src/shared/native-session-observation.ts";
import { WORKSPACE_GOAL_TOOL_NAMES } from "../src/shared/tool-names.ts";

test("workspace switches and goal calls observe canonical physical project keys, not directory names", async () => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-workspace-observation-"));
    const home = realpathSync(temporary.path);
    const codexHome = path.join(home, ".codex");
    mkdirSync(path.join(home, "Desktop"));
    const first = path.join(home, "same-name");
    const second = path.join(home, "Desktop", "same-name");
    for (const workspace of [first, second]) {
        execFileSync("git", ["init", "--quiet", "--initial-branch=main", workspace]);
    }
    const unknown = path.join(home, "unknown-project");
    mkdirSync(unknown);
    writeFileSync(path.join(unknown, ".git"), "not a Git pointer");
    ensureLocalAdmission(codexHome);
    const admission = createGatewayAdmission({
        repositoryRoot: first,
        home,
        codexHome,
        node: process.execPath,
        catalogueWorkspace: first,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    const firstKey = admission.workspaceKey(first);
    const secondKey = admission.workspaceKey(second);
    assert.match(firstKey ?? "", /^project-[a-f0-9]{64}$/u);
    assert.match(secondKey ?? "", /^project-[a-f0-9]{64}$/u);
    assert.notEqual(firstKey, secondKey);
    assert.equal(admission.workspaceKey(unknown), null);
    assert.equal(admission.workspaceControl?.resolve(unknown), unknown);
    const observations: NativeSessionObservation[] = [];
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                "orchestrator.workspace": {
                    kind: "workspace-control",
                    server: "workspace",
                    role: "orchestrator",
                    tools: [...WORKSPACE_CONTROL_TOOLS]
                },
                "orchestrator.workspace-goals": {
                    kind: "workspace-goals",
                    server: "workspace-goals",
                    role: "orchestrator",
                    tools: [...WORKSPACE_GOAL_TOOL_NAMES]
                }
            }
        },
        {
            gatewayEnv: { HOME: home, CODEX_HOME: codexHome },
            admission,
            chatgptSessions: createChatgptSessionObserver(async (observation) => {
                observations.push(observation);
            })
        }
    );
    const workspaceClient = new Client({ name: "workspace-observation", version: "1.0.0" });
    const goalClient = new Client({ name: "goal-observation", version: "1.0.0" });
    const meta = { "openai/session": "physical-project-workspace-observation" };
    try {
        const transport = (server: string) =>
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/orchestrator.${server}`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            });
        await Promise.all([workspaceClient.connect(transport("workspace")), goalClient.connect(transport("workspace-goals"))]);
        const callWorkspace = (name: string, workspace: string) => workspaceClient.callTool({ name, arguments: { workspace }, _meta: meta });
        const callGoal = () => goalClient.callTool({ name: "get_goal", arguments: {}, _meta: meta });
        const check = async (offset: number, expected: string | null) => {
            await setImmediate();
            const recent = observations.slice(offset);
            assert.ok(recent.length > 0);
            assert.equal(recent.at(-1)?.workspace, expected);
            assert.equal(
                recent.some((entry) => entry.workspace === "same-name"),
                false
            );
        };
        let offset = observations.length;
        assert.equal((await callWorkspace("set_workspace", first)).isError ?? false, false);
        await check(offset, firstKey);
        offset = observations.length;
        assert.equal((await callGoal()).isError ?? false, false);
        await check(offset, firstKey);
        offset = observations.length;
        assert.equal((await callWorkspace("change_workspace", second)).isError ?? false, false);
        await check(offset, secondKey);
        offset = observations.length;
        assert.equal((await callGoal()).isError ?? false, false);
        await check(offset, secondKey);
        const previous = observations.findLast((entry) => entry.workspace === secondKey);
        assert.ok(previous);
        // Deliver the actual gateway binding snapshots through authenticated
        // ingress, then delay one from the retired owner past the real switch.
        const recorder = new RouterEventRecorder({ logger: null });
        setDefaultRouterEventRecorder(recorder);
        const server = createServer((request, response) => {
            void didHandleObservationRoute(NATIVE_SESSION_EVENTS_PATH, request, response, {
                codexHome,
                async readRequestBody(request_) {
                    const chunks: Buffer[] = [];
                    for await (const chunk of request_) chunks.push(Buffer.from(chunk));
                    return Buffer.concat(chunks).toString("utf8");
                },
                recordLiveFeedEvent() {}
            });
        });
        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const address = server.address();
            assert.ok(address && typeof address === "object");
            const localAdmission = readLocalAdmission(codexHome);
            assert.ok(localAdmission);
            const post = async (observation: NativeSessionObservation) => {
                const response = await fetch(`http://127.0.0.1:${String(address.port)}${NATIVE_SESSION_EVENTS_PATH}`, {
                    method: "POST",
                    headers: { authorization: `Bearer ${localAdmission.key}`, "content-type": "application/json" },
                    body: JSON.stringify(observation)
                });
                await response.body?.cancel();
                return response.status;
            };
            const identity = nativeSessionIdentity(previous)!;
            assert.ok(previous.workspaceBinding);
            assert.equal(await post(previous), 200);
            assert.equal(agentActivity.getRecord(identity)?.workspace, secondKey);

            offset = observations.length;
            assert.equal((await callWorkspace("change_workspace", unknown)).isError ?? false, false);
            await check(offset, null);
            const current = observations.findLast((entry) => entry.workspace === null && entry.workspaceBinding !== undefined);
            assert.ok(current);
            assert.notEqual(current.workspaceBinding?.session, previous.workspaceBinding.session);
            offset = observations.length;
            assert.equal((await callGoal()).isError ?? false, false);
            await check(offset, null);
            const bindingFile = path.join(codexHome, "mcp-gateway", "external-workspaces.json");
            const before = readFileSync(bindingFile);
            assert.equal(await post(current), 200);
            assert.equal(agentActivity.getRecord(identity)?.workspace, null);
            assert.equal(await post(previous), 409);
            assert.equal(await post({ ...current, workspace: secondKey }), 409);
            const { workspaceBinding: _binding, ...heartbeat } = previous;
            assert.equal(await post({ ...heartbeat, workspace: null }), 200);
            assert.equal(await post(heartbeat), 200);
            assert.equal(agentActivity.getRecord(identity)?.workspace, null);
            assert.deepEqual(readFileSync(bindingFile), before);
            const logged = recorder.getRecentEvents();
            assert.deepEqual(
                logged.filter((entry) => entry.workspaceBindingObserved === true).map((entry) => entry.workspace),
                [secondKey, null]
            );
            assert.equal(
                logged.some((entry) => Object.hasOwn(entry, "workspaceBinding")),
                false
            );
        } finally {
            setDefaultRouterEventRecorder(null);
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        }
    } finally {
        await Promise.allSettled([workspaceClient.close(), goalClient.close(), pool.close()]);
    }
});
