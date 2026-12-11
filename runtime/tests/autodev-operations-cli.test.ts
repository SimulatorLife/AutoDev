import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Cli, Mcp } from "incur";

import { runMain } from "../src/cli/autodev.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function captureCli(
    argv: string[],
    environment: NodeJS.ProcessEnv = process.env
): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    let status = 0;
    await createAutoDevelopmentCli({ environment }).serve(argv, {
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

test("Incur CLI help lists the same operations exposed through its generated API", async () => {
    const definitions = createAutoDevelopmentCli();
    const response = await definitions.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(response.status, 200);
    const specification = (await response.json()) as { readonly paths?: Record<string, unknown> };
    const operationNames = Object.keys(specification.paths ?? {}).map((route) => route.slice(route.lastIndexOf("/") + 1));
    assert.ok(Object.hasOwn(specification.paths ?? {}, "/get-router-status"));

    const commands = Cli.toCommands.get(definitions);
    assert.ok(commands);
    const routerStatusTool = Mcp.collectTools(commands, []).find((tool) => tool.name === "get-router-status");
    assert.equal(routerStatusTool?.annotations?.readOnlyHint, true);

    const help = await captureCli([]);
    for (const operation of operationNames) {
        assert.ok(help.output.includes(operation), `Incur CLI help omits ${operation}`);
    }

    const recentHelp = await captureCli(["list-recent-sessions", "--help"]);
    assert.match(recentHelp.output, /--limit/u);

    const invalid = await captureCli(["list-recent-sessions", "--limit", "0"]);
    assert.notEqual(invalid.status, 0, "the CLI rejects the same invalid limit as HTTP and MCP");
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
