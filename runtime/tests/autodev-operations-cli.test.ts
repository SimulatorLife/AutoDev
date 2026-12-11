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
    const commands = output
        .slice(markerIndex + marker.length)
        .split(/\r?\n\r?\n/u, 1)[0] ?? "";
    const names = commands
        .split(/\r?\n/u)
        .map((line) => /^ {2}([a-z][a-z0-9-]*)\s{2,}/u.exec(line)?.[1])
        .filter((name): name is string => name !== undefined)
        .sort();
    assert.ok(names.length > 0, "Incur CLI help exposes operation names");
    return names;
}

test("Incur CLI help exactly matches the operator API operation inventory", async () => {
    const operatorActor = "test-operator";
    const definitions = createAutoDevelopmentCli({ operatorActor });
    const response = await definitions.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(response.status, 200);
    const specification = (await response.json()) as { readonly paths?: Record<string, unknown> };
    const operationNames = Object.keys(specification.paths ?? {})
        .map((route) => route.slice(route.lastIndexOf("/") + 1))
        .sort();
    assert.ok(Object.hasOwn(specification.paths ?? {}, "/get-router-status"));

    const commands = Cli.toCommands.get(definitions);
    assert.ok(commands);
    const routerStatusTool = Mcp.collectTools(commands, []).find((tool) => tool.name === "get-router-status");
    assert.equal(routerStatusTool?.annotations?.readOnlyHint, true);

    const help = await captureCli([], process.env, operatorActor);
    assert.deepEqual(
        operationNamesFromHelp(help.output),
        operationNames,
        "CLI help and generated OpenAPI expose the same operation inventory in both directions"
    );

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
