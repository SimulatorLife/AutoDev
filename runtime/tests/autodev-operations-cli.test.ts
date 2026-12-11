import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    CONTROL_API_AGENTS_SCHEMA_ID,
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_HOOKS_SCHEMA_ID,
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCPS_SCHEMA_ID,
    CONTROL_API_TOOLS_OPERATION_NAME,
    CONTROL_API_TOOLS_SCHEMA_ID
} from "@simulatorlife/autodev-core";
import { Cli, Mcp } from "incur";

import { runMain } from "../src/cli/autodev.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { chatgptGoalSetInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function captureCli(
    argv: string[],
    environment: NodeJS.ProcessEnv = process.env,
    operatorActor: string | null = null
): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    let status = 0;
    await createAutoDevelopmentCli({ environment, operatorActor }).serve(argv, {
        exit: (code) => {
            status = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    return { output: chunks.join(""), status };
}

test("the top-level CLI no longer dispatches the duplicate diagnostics command", () => {
    assert.throws(() => runMain(["diagnostics", "session-123"]), /unsupported command: diagnostics/u);
});

function operationNamesFromHelp(output: string): string[] {
    const marker = "Commands:\n";
    const markerIndex = output.indexOf(marker);
    assert.notEqual(markerIndex, -1, "Incur CLI help includes its operation inventory");
    const commands = output.slice(markerIndex + marker.length).split(/\r?\n\r?\n/u, 1)[0] ?? "";
    const names = commands
        .split(/\r?\n/u)
        .map((line) => /^ {2}(\S+)\s{2,}/u.exec(line)?.[1])
        .filter((name): name is string => name !== undefined)
        .sort();
    assert.ok(names.length > 0, "Incur CLI help exposes operation names");
    return names;
}

test("Incur CLI root help matches top-level commands in the operator API inventory", async () => {
    const operatorActor = "test-operator";
    const definitions = createAutoDevelopmentCli({ operatorActor });
    const response = await definitions.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(response.status, 200);
    const specification = (await response.json()) as { readonly paths?: Record<string, unknown> };
    const operationPaths = Object.keys(specification.paths ?? {});
    const operationNames = operationPaths.map((route) => route.slice(route.lastIndexOf("/") + 1)).sort();
    const rootCommandsFromApi = [
        ...new Set(operationPaths.map((route) => route.split("/").filter(Boolean)[0]).filter((name): name is string => name !== undefined))
    ].sort();
    assert.ok(Object.hasOwn(specification.paths ?? {}, "/get-router-status"));
    assert.ok(Object.hasOwn(specification.paths ?? {}, "/get-runtime-status"));
    assert.ok(Object.hasOwn(specification.paths ?? {}, "/get-qualification-status"));
    assert.ok(Object.hasOwn(specification.paths ?? {}, "/get-model-catalog"));
    assert.ok(Object.hasOwn(specification.paths ?? {}, "/get-control-api-contract"));
    assert.ok(Object.hasOwn(specification.paths ?? {}, `/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`));
    assert.ok(Object.hasOwn(specification.paths ?? {}, `/${CONTROL_API_TOOLS_OPERATION_NAME}`));
    assert.ok(Object.hasOwn(specification.paths ?? {}, `/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`));
    assert.ok(Object.hasOwn(specification.paths ?? {}, `/${CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME}`));
    assert.ok(Object.hasOwn(specification.paths ?? {}, "/get-agents"));
    assert.ok(Object.hasOwn(specification.paths ?? {}, "/get-hooks"));

    const globalGoalOperations = [
        "get-chatgpt-goal-status",
        "list-chatgpt-goal-probes",
        "get-chatgpt-goal-receipt",
        "pause-chatgpt-goal",
        "resume-chatgpt-goal",
        "cancel-chatgpt-goal",
        "archive-chatgpt-goal",
        "reconcile-chatgpt-goal"
    ];
    assert.deepEqual(
        operationNames.filter((name) => globalGoalOperations.includes(name)),
        globalGoalOperations.toSorted(),
        "the global goal API inventory is generated from the canonical Incur registry"
    );

    const commands = Cli.toCommands.get(definitions);
    assert.ok(commands);
    const operatorTools = Mcp.collectTools(commands, []);
    const operatorToolNames = operatorTools.map((tool) => tool.name);
    const routerStatusTool = operatorTools.find((tool) => tool.name === "get-router-status");
    const runtimeStatusTool = operatorTools.find((tool) => tool.name === "get-runtime-status");
    const qualificationStatusTool = operatorTools.find((tool) => tool.name === "get-qualification-status");
    const modelCatalogTool = operatorTools.find((tool) => tool.name === "get-model-catalog");
    const controlApiContractTool = operatorTools.find((tool) => tool.name === "get-control-api-contract");
    const evaluationsTool = operatorTools.find((tool) => tool.name === CONTROL_API_EVALUATIONS_OPERATION_NAME);
    const toolsCatalogTool = operatorTools.find((tool) => tool.name === CONTROL_API_TOOLS_OPERATION_NAME);
    const mcpCatalogTool = operatorTools.find((tool) => tool.name === CONTROL_API_MCP_CATALOG_OPERATION_NAME);
    const agentsTool = operatorTools.find((tool) => tool.name === "get-agents");
    const hooksTool = operatorTools.find((tool) => tool.name === "get-hooks");
    const agentEnablementTool = operatorTools.find((tool) => tool.name === CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME);
    assert.equal(routerStatusTool?.annotations?.readOnlyHint, true);
    assert.equal(runtimeStatusTool?.annotations?.readOnlyHint, true);
    assert.equal(qualificationStatusTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(qualificationStatusTool?.inputSchema.properties, {}, "the qualification operation has no MCP input parameters");
    assert.equal(modelCatalogTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(modelCatalogTool?.inputSchema.properties, {}, "the model catalog operation has no MCP input parameters");
    assert.equal(controlApiContractTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(controlApiContractTool?.inputSchema.properties, {}, "the API contract operation has no MCP input parameters");
    assert.equal(evaluationsTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(evaluationsTool?.inputSchema.properties, {}, "the Evaluations operation has no MCP input parameters");
    assert.equal(toolsCatalogTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(toolsCatalogTool?.inputSchema.properties, {}, "the tools catalog operation has no MCP input parameters");
    assert.equal(mcpCatalogTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(mcpCatalogTool?.inputSchema.properties, {}, "the MCP catalog operation has no MCP input parameters");
    assert.equal(agentsTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(agentsTool?.inputSchema.properties, {}, "the agents catalog operation has no MCP input parameters");
    assert.equal(hooksTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(hooksTool?.inputSchema.properties, {}, "the hooks declaration operation has no MCP input parameters");
    assert.deepEqual(Object.keys(agentEnablementTool?.inputSchema.properties ?? {}).sort(), ["enabled", "expectedRevision", "role"]);
    assert.equal(agentEnablementTool?.annotations?.readOnlyHint, false, "Agent enablement remains an operator mutation");
    for (const name of globalGoalOperations) assert.ok(operatorToolNames.includes(name), `operator MCP exposes ${name}`);
    const goalMutationNames = globalGoalOperations.filter((name) =>
        ["pause-chatgpt-goal", "resume-chatgpt-goal", "cancel-chatgpt-goal", "archive-chatgpt-goal", "reconcile-chatgpt-goal"].includes(name)
    );
    const viewerCommands = Cli.toCommands.get(createAutoDevelopmentCli({ environment: process.env }));
    assert.ok(viewerCommands);
    const viewerToolNames = Mcp.collectTools(viewerCommands, []).map((tool) => tool.name);
    for (const name of globalGoalOperations.filter((name) => !goalMutationNames.includes(name))) {
        assert.ok(viewerToolNames.includes(name), `viewer MCP exposes read operation ${name}`);
    }
    assert.ok(viewerToolNames.includes("get-runtime-status"), "viewer MCP exposes the canonical runtime status read");
    assert.ok(viewerToolNames.includes("get-qualification-status"), "viewer MCP exposes the canonical qualification status read");
    assert.ok(viewerToolNames.includes("get-model-catalog"), "viewer MCP exposes the canonical model catalog read");
    assert.ok(viewerToolNames.includes("get-control-api-contract"), "viewer MCP exposes the canonical API contract read");
    assert.ok(viewerToolNames.includes(CONTROL_API_EVALUATIONS_OPERATION_NAME), "viewer MCP exposes the canonical Evaluations read");
    assert.ok(viewerToolNames.includes(CONTROL_API_TOOLS_OPERATION_NAME), "viewer MCP exposes the canonical Tools catalog read");
    assert.ok(viewerToolNames.includes(CONTROL_API_MCP_CATALOG_OPERATION_NAME), "viewer MCP exposes the canonical MCP catalog read");
    assert.ok(viewerToolNames.includes("get-agents"), "viewer MCP exposes the canonical Agents catalog read");
    assert.ok(viewerToolNames.includes("get-hooks"), "viewer MCP exposes the canonical Hooks declaration read");
    assert.ok(!viewerToolNames.includes(CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME), "viewer MCP hides Agent enablement mutation");
    for (const name of goalMutationNames) assert.ok(!viewerToolNames.includes(name), `viewer MCP hides mutation ${name}`);

    const help = await captureCli([], process.env, operatorActor);
    assert.deepEqual(
        operationNamesFromHelp(help.output),
        rootCommandsFromApi,
        "root CLI help exposes each top-level operation and nested command group in the generated OpenAPI inventory"
    );

    const recentHelp = await captureCli(["list-recent-sessions", "--help"]);
    assert.match(recentHelp.output, /--limit/u);

    const invalid = await captureCli(["list-recent-sessions", "--limit", "0"]);
    assert.notEqual(invalid.status, 0, "the CLI rejects the same invalid limit as HTTP and MCP");
});

test("global ChatGPT goal status returns the same read through CLI, MCP, and HTTP", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-operation-parity-"));
    const codexHome = path.join(root.path, ".codex");
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
    store.set(
        {
            conversationKey: "0123456789abcdef01234567",
            role: "orchestrator",
            workspace: REPO_ROOT,
            session: "goal-status-parity"
        },
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "goal-status-parity",
            title: "Keep global goal operations aligned",
            rawCommand: "/goal Preserve the canonical operation output"
        })
    );
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        CODEX_HOME: codexHome,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPO_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "goal-status-parity"
    };
    const cli = createAutoDevelopmentCli({ environment });

    const httpResponse = await cli.fetch(new Request("http://autodev.test/get-chatgpt-goal-status"));
    assert.equal(httpResponse.status, 200);
    const httpResult = (await httpResponse.json()) as { readonly data: unknown };
    const goalSnapshot = (value: unknown) => {
        const status = value as {
            readonly schema: string;
            readonly automaticContinuationTransport: string;
            readonly userConfirmedContinuationTransport: string;
            readonly userConfirmedContinuationRoles: readonly string[];
            readonly goals: readonly {
                readonly recordKey: string;
                readonly revision: number;
                readonly status: string;
                readonly title: string;
                readonly objective: string | null;
            }[];
        };
        return {
            schema: status.schema,
            automaticContinuationTransport: status.automaticContinuationTransport,
            userConfirmedContinuationTransport: status.userConfirmedContinuationTransport,
            userConfirmedContinuationRoles: status.userConfirmedContinuationRoles,
            goals: status.goals.map(({ recordKey, revision, status: goalStatus, title, objective }) => ({
                recordKey,
                revision,
                status: goalStatus,
                title,
                objective
            }))
        };
    };

    const cliResult = await captureCli(["get-chatgpt-goal-status", "--json"], environment);
    assert.equal(cliResult.status, 0);
    const cliEnvelope = JSON.parse(cliResult.output) as { readonly ok?: boolean; readonly data?: unknown };
    const cliData = cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope;
    assert.deepEqual(goalSnapshot(cliData), goalSnapshot(httpResult.data));

    const mcpResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "get-chatgpt-goal-status", arguments: {} }
            })
        })
    );
    assert.equal(mcpResponse.status, 200);
    const mcpResult = (await mcpResponse.json()) as {
        readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
    };
    const textContent = mcpResult.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(textContent);
    assert.deepEqual(goalSnapshot(JSON.parse(textContent)), goalSnapshot(httpResult.data));
});

async function assertReadOperationParity(
    operationName: string,
    schemaId: string,
    session: string,
    environmentOverrides: NodeJS.ProcessEnv = {}
): Promise<void> {
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        ...environmentOverrides,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPO_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: session
    };
    const cli = createAutoDevelopmentCli({ environment });
    const httpResponse = await cli.fetch(new Request(`http://autodev.test/${operationName}`));
    assert.equal(httpResponse.status, 200);
    const httpEnvelope = (await httpResponse.json()) as { readonly data: unknown };

    const cliResult = await captureCli([operationName, "--json"], environment);
    assert.equal(cliResult.status, 0);
    const cliEnvelope = JSON.parse(cliResult.output) as { readonly ok?: boolean; readonly data?: unknown };
    assert.deepEqual(cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope, httpEnvelope.data);

    const toolListResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} })
        })
    );
    assert.equal(toolListResponse.status, 200);
    const toolListEnvelope = (await toolListResponse.json()) as {
        readonly result?: {
            readonly tools?: readonly {
                readonly name: string;
                readonly inputSchema?: {
                    readonly properties?: Record<string, unknown>;
                    readonly additionalProperties?: boolean;
                };
            }[];
        };
    };
    const operationTool = toolListEnvelope.result?.tools?.find((tool) => tool.name === operationName);
    assert.ok(operationTool);
    assert.deepEqual(operationTool.inputSchema?.properties, {});
    assert.equal(operationTool.inputSchema?.additionalProperties, false);

    const mcpResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: operationName, arguments: {} }
            })
        })
    );
    assert.equal(mcpResponse.status, 200);
    const mcpEnvelope = (await mcpResponse.json()) as {
        readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
    };
    const textContent = mcpEnvelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(textContent);
    assert.deepEqual(JSON.parse(textContent), httpEnvelope.data);
    assert.equal((httpEnvelope.data as { readonly schema: string }).schema, schemaId, "all surfaces return the canonical contract");

    const invalidCli = await captureCli([operationName, "--unexpected", "true"], environment);
    assert.notEqual(invalidCli.status, 0, "the CLI rejects unknown operation input");
    const invalidHttp = await cli.fetch(new Request(`http://autodev.test/${operationName}?unexpected=true`));
    assert.equal(invalidHttp.status, 400, "HTTP rejects unknown operation input");

    const invalidMcpResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: operationName, arguments: { unexpected: true } }
            })
        })
    );
    assert.equal(invalidMcpResponse.status, 200);
    const invalidMcpEnvelope = (await invalidMcpResponse.json()) as { readonly result?: { readonly isError?: boolean } };
    assert.equal(invalidMcpEnvelope.result?.isError, true, "MCP rejects unknown operation input");
}

test("tools catalog returns the same CLI, MCP, and HTTP result and rejects unknown input", async () => {
    await assertReadOperationParity(CONTROL_API_TOOLS_OPERATION_NAME, CONTROL_API_TOOLS_SCHEMA_ID, "tools-catalog-parity");
});

test("MCP catalog returns the same CLI, MCP, and HTTP result and rejects unknown input", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-mcp-catalog-parity-"));
    await assertReadOperationParity(CONTROL_API_MCP_CATALOG_OPERATION_NAME, CONTROL_API_MCPS_SCHEMA_ID, "mcp-catalog-parity", {
        CODEX_HOME: path.join(root.path, ".codex")
    });
});

test("agents catalog returns the same CLI, MCP, and HTTP result and rejects unknown input", async () => {
    await assertReadOperationParity("get-agents", CONTROL_API_AGENTS_SCHEMA_ID, "agents-catalog-parity");
});

test("hooks declaration returns the same CLI, MCP, and HTTP result and rejects unknown input", async () => {
    await assertReadOperationParity("get-hooks", CONTROL_API_HOOKS_SCHEMA_ID, "hooks-catalog-parity");
});

test("router status requires orchestrator scope and the active AutoDev repository", async () => {
    const rejectedRole = await captureCli(["get-router-status"], {});
    assert.notEqual(rejectedRole.status, 0);
    assert.match(rejectedRole.output, /available only to the orchestrator role/u);

    const rejectedWorkspace = await captureCli(["get-router-status"], {
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: fileURLToPath(new URL("../", import.meta.url)),
        AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "router-status-scope-test"
    });
    assert.notEqual(rejectedWorkspace.status, 0);
    assert.match(rejectedWorkspace.output, /available only while the AutoDev repository is the active workspace/u);
});

test("router status returns the same redacted status through generated HTTP and MCP operations", async () => {
    const payload = {
        schema: "autodev-router-status-v2",
        router: "test-router",
        pid: 17,
        routerInstanceId: "test-instance",
        startedAt: "2026-09-30T00:00:00.000Z",
        routing: { enabledOrchestratorProviders: ["openai"], enabledSubagentProviders: ["openai"] },
        providers: { openai: { status: "ready", active: 1, attempts: 20 } },
        concurrency: { effectivePerSessionLimit: 4, activeSessions: 1 },
        usage: { byOrigin: { orchestrator: { attempts: 7 } } },
        recentEvents: [{ requestId: "private-request" }],
        liveFeed: [{ prompt: "private-prompt" }]
    };
    const server = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    try {
        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPO_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "router-status-operation-test",
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: String(address.port)
        };
        const cli = createAutoDevelopmentCli({ environment });
        const httpResponse = await cli.fetch(new Request("http://autodev.test/get-router-status"));
        assert.equal(httpResponse.status, 200);
        const httpResult = (await httpResponse.json()) as { readonly data: unknown };
        assert.deepEqual(httpResult.data, {
            schema: payload.schema,
            router: payload.router,
            pid: payload.pid,
            routerInstanceId: payload.routerInstanceId,
            startedAt: payload.startedAt,
            routing: payload.routing,
            providers: { openai: { status: "ready", active: 1 } },
            concurrency: payload.concurrency
        });

        const cliResult = await captureCli(["get-router-status", "--json"], environment);
        assert.equal(cliResult.status, 0);
        const cliEnvelope = JSON.parse(cliResult.output) as { readonly ok?: boolean; readonly data?: unknown };
        assert.deepEqual(cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope, httpResult.data);

        const mcpResponse = await cli.fetch(
            new Request("http://autodev.test/mcp", {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "get-router-status", arguments: {} }
                })
            })
        );
        assert.equal(mcpResponse.status, 200);
        const mcpResult = (await mcpResponse.json()) as {
            readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
        };
        const textContent = mcpResult.result?.content?.find((content) => content.type === "text")?.text;
        assert.ok(textContent);
        assert.deepEqual(JSON.parse(textContent), httpResult.data);
        assert.doesNotMatch(textContent, /private-request|private-prompt|attempts/u);
    } finally {
        await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
        });
    }
});
