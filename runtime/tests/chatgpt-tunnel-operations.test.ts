import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    CHATGPT_TUNNEL_SCHEMA_ID,
    type ChatgptTunnelStatus,
    CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME,
    CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH
} from "@simulatorlife/autodev-core";
import { type Cli, Openapi } from "incur";

import { type AutoDevelopmentOperationAudit, didHandleAutoDevelopmentOperationsRequest } from "../src/control-api/operations.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { isTunnelProfileCurrent, withTunnelProfileChannels } from "../src/platform/chatgpt-tunnel-install.ts";
import { makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "s".repeat(64);
const HOME_DIRECTORY = "/tmp/autodev-chatgpt-tunnel-home";
const CODEX_HOME = "/tmp/autodev-chatgpt-tunnel-codex";
const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const INITIAL_STATUS: ChatgptTunnelStatus = {
    schema: CHATGPT_TUNNEL_SCHEMA_ID,
    revision: "a".repeat(64),
    configured: true,
    enabled: true,
    ready: true,
    roles: ["orchestrator"],
    tunnelId: "tunnel-fixture"
};
const UPDATED_STATUS: ChatgptTunnelStatus = {
    ...INITIAL_STATUS,
    revision: "b".repeat(64),
    enabled: false,
    ready: false
};
const MUTATION = {
    action: "disable",
    expectedRevision: INITIAL_STATUS.revision
} as const;

type TunnelCommandCall = {
    readonly command: string;
    readonly arguments: readonly string[];
    readonly input: string;
    readonly timeoutMs: number | undefined;
    readonly stdio: unknown;
};
type AutoDevelopmentOptions = NonNullable<Parameters<typeof createAutoDevelopmentCli>[0]>;
type TunnelDependencies = NonNullable<AutoDevelopmentOptions["chatgptTunnel"]>;

function tunnelDependencies(commandCalls: TunnelCommandCall[]): TunnelDependencies {
    let currentStatus = INITIAL_STATUS;
    return {
        status: async () => currentStatus,
        runCommand: async (command, arguments_, options) => {
            commandCalls.push({
                command,
                arguments: arguments_,
                input: String(options?.input ?? ""),
                timeoutMs: options?.timeoutMs,
                stdio: options?.stdio
            });
            currentStatus = UPDATED_STATUS;
            return { status: 0, stdout: "", stderr: "" };
        }
    };
}

function operationCli(dependencies: TunnelDependencies): Cli.Cli {
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: HOME_DIRECTORY,
        CODEX_HOME,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "chatgpt-tunnel-operations-test"
    };
    return createAutoDevelopmentCli({
        environment,
        operatorActor: "operator",
        chatgptTunnel: dependencies
    });
}

async function runCli(cli: Cli.Cli, operation: string, arguments_: readonly string[] = []): Promise<unknown> {
    const chunks: string[] = [];
    let exitCode = 0;
    await cli.serve([operation, ...arguments_, "--json"], {
        exit: (code: number) => {
            exitCode = code;
        },
        stdout: (chunk: string) => {
            chunks.push(chunk);
        }
    });
    assert.equal(exitCode, 0, chunks.join(""));
    const envelope = JSON.parse(chunks.join("")) as { readonly ok?: boolean; readonly data?: unknown };
    return envelope.ok === true ? envelope.data : envelope;
}

async function runMcp(cli: Cli.Cli, operation: string, arguments_: Record<string, unknown>): Promise<unknown> {
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: operation, arguments: arguments_ }
            })
        })
    );
    assert.equal(response.status, 200);
    const envelope = (await response.json()) as {
        readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
    };
    const content = envelope.result?.content?.find((item) => item.type === "text")?.text;
    assert.ok(content, operation + " should return JSON text through MCP");
    return JSON.parse(content);
}

async function withControlApiConfig<T>(run: () => Promise<T>): Promise<T> {
    const previous = {
        home: process.env.HOME,
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS
    };
    process.env.HOME = HOME_DIRECTORY;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_VIEWERS = "viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "operator";
    try {
        return await run();
    } finally {
        if (previous.home === undefined) delete process.env.HOME;
        else process.env.HOME = previous.home;
        if (previous.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previous.token;
        if (previous.viewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previous.viewers;
        if (previous.operators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previous.operators;
    }
}

async function requestGateway(method: string, operation: string, actor: string, dependencies: TunnelDependencies, body?: Record<string, unknown>) {
    const pathname = CONTROL_API_OPERATIONS_PATH + "/" + operation;
    const request = makeRequest(method, pathname, body);
    Object.assign(request.headers, {
        authorization: "Bearer " + SERVICE_TOKEN,
        "x-autodev-actor": actor
    });
    const response = responseRecorder();
    await didHandleControlApiRequest(request, response, pathname, {
        repositoryRoot: REPOSITORY_ROOT,
        codexHome: CODEX_HOME,
        operationsCliFactory: (environment, controlActor) =>
            createAutoDevelopmentCli({
                environment,
                operatorActor: controlActor.role === "operator" ? controlActor.actor : null,
                chatgptTunnel: dependencies
            })
    });
    return response;
}

test("ChatGPT tunnel operations derive their CLI, MCP, OpenAPI, and authenticated gateway contracts from Incur", async () => {
    const commandCalls: TunnelCommandCall[] = [];
    const dependencies = tunnelDependencies(commandCalls);
    const cli = operationCli(dependencies);
    const openapi = Openapi.fromCli(cli);

    assert.ok(openapi.paths?.["/" + CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME]?.get);
    assert.ok(openapi.paths?.["/" + CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME]?.patch);

    const toolListResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
        })
    );
    assert.equal(toolListResponse.status, 200);
    const toolList = (await toolListResponse.json()) as {
        readonly result?: {
            readonly tools?: readonly { readonly name: string; readonly inputSchema?: unknown }[];
        };
    };
    const tools = toolList.result?.tools ?? [];
    assert.ok(tools.some((tool) => tool.name === CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME));
    assert.ok(tools.some((tool) => tool.name === CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME));

    assert.deepEqual(await runCli(cli, CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME), INITIAL_STATUS);
    assert.deepEqual(await runMcp(cli, CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME, {}), INITIAL_STATUS);

    const readResponse = await withControlApiConfig(() =>
        requestGateway("GET", CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME, "viewer", dependencies)
    );
    assert.equal(readResponse.statusCode, 200, readResponse.body);
    assert.deepEqual(responseBody(readResponse)?.data, INITIAL_STATUS);

    const cliMutation = await runCli(cli, CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME, [
        "--action",
        MUTATION.action,
        "--expected-revision",
        MUTATION.expectedRevision
    ]);
    const mcpMutation = await runMcp(cli, CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME, { ...MUTATION });
    const operatorResponse = await withControlApiConfig(() =>
        requestGateway("PATCH", CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME, "operator", dependencies, { ...MUTATION })
    );

    assert.equal(operatorResponse.statusCode, 200, operatorResponse.body);
    assert.deepEqual(cliMutation, UPDATED_STATUS);
    assert.deepEqual(mcpMutation, UPDATED_STATUS);
    assert.deepEqual(responseBody(operatorResponse)?.data, UPDATED_STATUS);

    const mutationPath = CONTROL_API_OPERATIONS_PATH + "/" + CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME;
    const audit: AutoDevelopmentOperationAudit[] = [];
    const auditResponse = responseRecorder();
    const auditHandled = await didHandleAutoDevelopmentOperationsRequest(
        makeRequest("PATCH", mutationPath, { ...MUTATION }),
        auditResponse,
        mutationPath,
        { actor: "operator", role: "operator" },
        {
            cli,
            fetch: (request) => cli.fetch(request),
            audit: (record) => {
                audit.push(record);
            }
        }
    );
    assert.equal(auditHandled, true);
    assert.equal(auditResponse.statusCode, 200, auditResponse.body);
    assert.equal(audit[0]?.action, "update_chatgpt_tunnel");
    assert.equal(audit[0]?.resource, mutationPath);
    assert.equal(audit[0]?.outcome, "ok");

    assert.equal(commandCalls.length, 4);
    for (const call of commandCalls) {
        assert.deepEqual(call, {
            command: process.execPath,
            arguments: [path.join(CODEX_HOME, "src/platform/chatgpt-tunnel-install.ts"), "control", REPOSITORY_ROOT, HOME_DIRECTORY, CODEX_HOME],
            input: JSON.stringify(MUTATION),
            timeoutMs: 240_000,
            stdio: "ignore"
        });
    }

    const deniedResponse = await withControlApiConfig(() =>
        requestGateway("PATCH", CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME, "viewer", dependencies, { ...MUTATION })
    );
    assert.equal(deniedResponse.statusCode, 403, deniedResponse.body);
    assert.equal(commandCalls.length, 4, "viewer authorization is enforced before the trusted installer runs");
});

test("tunnel profile YAML helpers preserve comments and validate profile structure", () => {
    const original = [
        "# Generated by tunnel-client",
        "control_plane:",
        '  api_key: "env:AUTODEV_CHATGPT_TUNNEL_API_KEY"',
        "health:",
        '  listen_addr: "127.0.0.1:3311"',
        "mcp:",
        "  oauth_discovery: disabled",
        "",
        "  server_urls:",
        "    - channel: old",
        '      url: "http://127.0.0.1:9999/old"'
    ].join("\n");
    const channels = [{ channel: "main", url: "http://127.0.0.1:3312/chatgpt/mcp" }] as const;

    const updated = withTunnelProfileChannels(original, channels);
    assert.match(updated, /# Generated by tunnel-client/u);
    assert.match(updated, /oauth_discovery: disabled/u);
    assert.equal(isTunnelProfileCurrent(updated, channels), true);
    assert.equal(
        isTunnelProfileCurrent(`# commands: comment should not trigger rejection\n${updated}`, channels),
        true,
        "comments must not trigger structural commands rejection"
    );
    assert.equal(isTunnelProfileCurrent(`${updated}\ncommands:\n  - name: legacy\n`, channels), false);
    assert.equal(isTunnelProfileCurrent(updated.replace("env:AUTODEV_CHATGPT_TUNNEL_API_KEY", "file:/tmp/secret"), channels), false);
    assert.equal(isTunnelProfileCurrent(updated, [{ channel: "main", url: "http://127.0.0.1:4000/chatgpt/mcp" }]), false);
    assert.throws(() => withTunnelProfileChannels("health:\n  listen_addr: 127.0.0.1:3311\n", channels), /no mcp section/u);
});
