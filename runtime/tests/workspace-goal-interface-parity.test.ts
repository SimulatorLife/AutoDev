import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { isRecord } from "@simulatorlife/autodev-core";

import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { createWorkspaceGoalOperations, type WorkspaceGoalOperationsContext } from "../src/operations/workspace-goals.ts";
import { WORKSPACE_GOAL_TOOL_NAMES } from "../src/shared/tool-names.ts";

const CLI_CONVERSATION = "1234567890abcdef12345678";
const MCP_CONVERSATION = "abcdef1234567890abcdef12";
const ROLE = "orchestrator";

function fixture(directory: string) {
    const home = realpathSync(directory);
    const codexHome = path.join(home, ".codex");
    const project = path.join(home, "AutoDev");
    mkdirSync(path.join(project, ".git"), { recursive: true });
    ensureLocalAdmission(codexHome);
    return { home, codexHome, project };
}

function normalizeGeneratedValues(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalizeGeneratedValues);
    if (!isRecord(value)) return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => {
            if (key === "activeElapsedMs") return [key, "<execution-time>"];
            if (
                typeof entry === "string" &&
                (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(entry) || /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/u.test(entry))
            ) {
                return [key, "<generated-value>"];
            }
            return [key, normalizeGeneratedValues(entry)];
        })
    );
}

function resultObject(value: unknown): Record<string, unknown> {
    assert.ok(isRecord(value));
    if (isRecord(value.structuredContent)) return value.structuredContent;
    assert.ok(Array.isArray(value.content));
    const textBlock = value.content.find((block: unknown) => isRecord(block) && block.type === "text");
    assert.ok(isRecord(textBlock) && typeof textBlock.text === "string");
    const parsed: unknown = JSON.parse(textBlock.text);
    assert.ok(isRecord(parsed));
    return parsed;
}

function cliOptions(input: Record<string, string | number>): string[] {
    return Object.entries(input).flatMap(([name, value]) => [
        "--" + name.replaceAll(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase()),
        String(value)
    ]);
}

async function runCli(
    cli: ReturnType<typeof createWorkspaceGoalOperations>,
    name: string,
    input: Record<string, string | number>
): Promise<Record<string, unknown>> {
    const chunks: string[] = [];
    let exitCode: number | null = null;
    await cli.serve([name.replaceAll("_", "-"), ...cliOptions(input), "--json"], {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    assert.ok(exitCode === null || exitCode === 0, "the CLI operation should succeed");
    const parsed: unknown = JSON.parse(chunks.join(""));
    assert.ok(isRecord(parsed));
    const data = parsed.data ?? parsed;
    assert.ok(isRecord(data));
    return data;
}

async function connectMcp(cli: ReturnType<typeof createAutoDevelopmentCli>) {
    const endpoint = "http://autodev.test/mcp";
    const initResponse = await cli.fetch(
        new Request(endpoint, {
            method: "POST",
            headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    clientInfo: { name: "workspace-goal-parity-test", version: "1.0.0" }
                }
            })
        })
    );
    assert.equal(initResponse.status, 200);
    const initialized = (await initResponse.json()) as {
        readonly result?: { readonly protocolVersion?: string };
    };
    const sessionId = initResponse.headers.get("mcp-session-id");
    const headers = {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": initialized.result?.protocolVersion ?? "2025-03-26",
        ...(sessionId && { "mcp-session-id": sessionId })
    };
    const send = (message: Record<string, unknown>) => cli.fetch(new Request(endpoint, { method: "POST", headers, body: JSON.stringify(message) }));
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });

    return {
        listTools: async () => {
            const response = await send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
            assert.equal(response.status, 200);
            const listed = (await response.json()) as {
                readonly result?: { readonly tools?: readonly { readonly name: string }[] };
            };
            assert.ok(listed.result?.tools);
            return listed.result.tools;
        },
        callTool: async (name: string, arguments_: Record<string, string | number>, metadata?: Record<string, unknown>) => {
            const response = await send({
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name, arguments: arguments_, ...(metadata && { _meta: metadata }) }
            });
            assert.equal(response.status, 200);
            const called = (await response.json()) as { readonly result?: unknown };
            assert.ok(called.result);
            return called.result;
        },
        close: async () => {
            if (sessionId) {
                await cli.fetch(new Request(endpoint, { method: "DELETE", headers }));
            }
        }
    };
}

test("trusted workspace-goal operations execute with matching results through the native CLI and authorized MCP", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-workspace-goal-parity-"));
    const f = fixture(root.path);
    const admission = createGatewayAdmission({
        repositoryRoot: f.project,
        home: f.home,
        codexHome: f.codexHome,
        node: process.execPath,
        catalogueWorkspace: f.project,
        runtimeSource: path.resolve(import.meta.dirname, "../src")
    });
    const control = admission.workspaceControl;
    assert.ok(control);
    control.select(CLI_CONVERSATION, ROLE, f.project, false);
    control.select(MCP_CONVERSATION, ROLE, f.project, false);

    const contextFor = (conversationKey: string): WorkspaceGoalOperationsContext => ({
        role: ROLE,
        control,
        conversationKey: () => conversationKey,
        continuationWidget: false,
        inspectScopeActivity: () => ({ busy: false })
    });
    const cli = createWorkspaceGoalOperations(contextFor(CLI_CONVERSATION));
    const mcpCli = createAutoDevelopmentCli({
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: ROLE,
            AUTODEV_MCP_WORKSPACE: f.project,
            AUTODEV_INTERNAL_REPO_ROOT: f.project,
            AUTODEV_XACPX_COORDINATOR_SESSION: "workspace-goal-interface-parity",
            CODEX_HOME: f.codexHome
        },
        operatorActor: "workspace-goal-parity-test",
        workspaceGoals: contextFor(MCP_CONVERSATION)
    });
    const mcp = await connectMcp(mcpCli);
    try {
        const exposedTools = new Set((await mcp.listTools()).map((tool) => tool.name));
        for (const name of WORKSPACE_GOAL_TOOL_NAMES) {
            assert.ok(exposedTools.has(name), "the trusted MCP surface exposes " + name);
        }
        const call = async (name: (typeof WORKSPACE_GOAL_TOOL_NAMES)[number], input: Record<string, string | number> = {}) => {
            const cliResult = await runCli(cli, name, input);
            const mcpResult = resultObject(await mcp.callTool(name, input));
            assert.deepEqual(
                normalizeGeneratedValues(cliResult),
                normalizeGeneratedValues(mcpResult),
                name + " returns the same operation result through CLI and MCP"
            );
            return { cli: cliResult, mcp: mcpResult };
        };

        await call("get_goal");
        const setInput = {
            title: "Unified workspace-goal interface parity",
            rawCommand: "/goal Unified workspace-goal interface parity",
            expectedRevision: 0,
            idempotencyKey: "workspace-goal-parity-set-0001"
        };
        const set = await call("set_goal", setInput);
        assert.equal(set.cli.status, "set");
        assert.equal(set.cli.revision, 1);

        const afterSet = await call("get_goal");
        assert.equal(afterSet.cli.goal && isRecord(afterSet.cli.goal) ? afterSet.cli.goal.title : undefined, setInput.title);

        const pause = await call("update_goal", {
            expectedRevision: 1,
            idempotencyKey: "workspace-goal-parity-pause-0001",
            status: "paused",
            rawCommand: "/goal pause"
        });
        assert.equal(pause.cli.status, "updated");

        const afterPause = await call("get_goal");
        assert.equal(afterPause.cli.goal && isRecord(afterPause.cli.goal) ? afterPause.cli.goal.status : undefined, "paused");

        const continuation = await call("request_goal_continuation", { expectedRevision: afterPause.cli.revision as number });
        assert.equal(continuation.cli.continuationReady, false);

        const beforeClear = await call("get_goal");
        assert.equal(beforeClear.cli.revision, beforeClear.mcp.revision);
        const clear = await call("clear_goal", {
            expectedRevision: beforeClear.cli.revision as number,
            idempotencyKey: "workspace-goal-parity-clear-0001",
            rawCommand: "/goal clear"
        });
        assert.equal(clear.cli.status, "cleared");

        const afterClear = await call("get_goal");
        assert.equal(afterClear.cli.goal, null);
    } finally {
        await mcp.close();
    }
});

/**
Valid input for every goal command, so a refusal comes from admission.
*/
const GOAL_COMMAND_INPUTS: Readonly<Record<(typeof WORKSPACE_GOAL_TOOL_NAMES)[number], Readonly<Record<string, string | number>>>> = {
    get_goal: {},
    set_goal: { title: "Admission", rawCommand: "/goal Admission", expectedRevision: 0, idempotencyKey: "goal-admission-set-0001" },
    update_goal: { expectedRevision: 1, idempotencyKey: "goal-admission-update-0001", progressPercent: 10 },
    clear_goal: { expectedRevision: 1, idempotencyKey: "goal-admission-clear-0001", rawCommand: "/goal clear" },
    request_goal_continuation: { expectedRevision: 1 }
};

async function refusedCliOutput(context: WorkspaceGoalOperationsContext | undefined, name: (typeof WORKSPACE_GOAL_TOOL_NAMES)[number]) {
    const chunks: string[] = [];
    let exitCode: number | null = null;
    await createWorkspaceGoalOperations(context).serve([name.replaceAll("_", "-"), ...cliOptions(GOAL_COMMAND_INPUTS[name]), "--json"], {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    assert.equal(exitCode, 1, name + " is refused");
    return chunks.join("");
}

test("every goal command refuses an inadmissible request before it reads or changes workspace state", async () => {
    const reached: string[] = [];
    const control = new Proxy({} as WorkspaceGoalOperationsContext["control"], {
        get: (_target, property) => {
            reached.push(String(property));
            throw new Error("workspace state was reached");
        }
    });
    const changing: string[] = [];
    const context: WorkspaceGoalOperationsContext = {
        role: ROLE,
        control,
        conversationKey: () => CLI_CONVERSATION,
        isWorkspaceChanging: (key, role) => {
            changing.push(`${key}:${role}`);
            return true;
        }
    };
    for (const name of WORKSPACE_GOAL_TOOL_NAMES) {
        assert.match(await refusedCliOutput(undefined, name), /Authenticated workspace goal context is unavailable/u);
        // Identity is settled first: a change in progress is only answered to a known conversation.
        assert.match(
            await refusedCliOutput({ ...context, conversationKey: () => null }, name),
            /A trusted platform conversation identity is required/u
        );
        assert.deepEqual(changing, []);
        assert.match(await refusedCliOutput(context, name), /A workspace change is in progress; retry after it settles/u);
        assert.deepEqual(changing.splice(0), [`${CLI_CONVERSATION}:${ROLE}`]);
    }
    assert.deepEqual(reached, []);
});

test("goal commands take identity from MCP metadata, and from the authenticated request only without it", async () => {
    const observed: unknown[] = [];
    const context: WorkspaceGoalOperationsContext = {
        role: ROLE,
        control: {} as WorkspaceGoalOperationsContext["control"],
        conversationKey: (metadata) => {
            observed.push(metadata);
            return null;
        },
        metadataForRequest: (request) => ({ source: "request", path: new URL(request.url).pathname })
    };
    await createWorkspaceGoalOperations(context).fetch(new Request("http://autodev.test/get-goal"));
    assert.deepEqual(observed.splice(0), [{ source: "request", path: "/get-goal" }]);
    await refusedCliOutput(context, "get_goal");
    assert.deepEqual(observed.splice(0), [undefined]);

    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-identity-"));
    const f = fixture(temporary.path);
    const mcp = await connectMcp(
        createAutoDevelopmentCli({
            environment: {
                ...process.env,
                AUTODEV_AGENT_ROLE: ROLE,
                AUTODEV_MCP_WORKSPACE: f.project,
                AUTODEV_INTERNAL_REPO_ROOT: f.project,
                AUTODEV_XACPX_COORDINATOR_SESSION: "workspace-goal-identity",
                CODEX_HOME: f.codexHome
            },
            operatorActor: "workspace-goal-identity-test",
            workspaceGoals: context
        })
    );
    try {
        await mcp.callTool("get_goal", {}, { source: "mcp" });
        assert.deepEqual(observed, [{ source: "mcp" }]);
    } finally {
        await mcp.close();
    }
});
