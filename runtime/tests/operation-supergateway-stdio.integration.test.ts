import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
    chatgptSupergatewayEnvironment,
    renderChatgptBackendPoolConfig,
    renderChatgptSupergatewayConfig,
    supergatewayConfigSchema
} from "../src/config/render-chatgpt-supergateway.ts";
import { CHATGPT_MCP_POOL_PORT_ENV, CHATGPT_MCP_POOL_TOKEN_ENV, startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { admitExternalWorkspace } from "../src/mcp/external-workspace-admission.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { MCP_SERVER_AUTODEV } from "../src/shared/tool-names.ts";
import { didStopChild } from "../src/shared/bounded-wait.ts";
import { resolveSupergateway } from "../src/platform/mcp-gateway-service.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUNTIME_ROOT = fileURLToPath(new URL("..", import.meta.url));
const AUTODEV_MCP_ENTRYPOINT = fileURLToPath(new URL("../src/mcp/autodev-main.ts", import.meta.url));

async function allocateLoopbackPort(): Promise<number> {
    const server = createNetServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
    });
    return address.port;
}

async function stopProcess(process: ChildProcess | undefined): Promise<void> {
    if (!process) return;
    const stopped = await didStopChild(process, { termGraceMs: 5000, killGraceMs: 1000 });
    assert.ok(stopped, "Supergateway fixture did not exit after SIGKILL.");
}

function appendLog(current: string, chunk: Buffer | string): string {
    return (current + String(chunk)).slice(-8192);
}

function containsTextContent(value: unknown): boolean {
    if (!Array.isArray(value)) return false;
    return value.some((item: unknown) => {
        if (typeof item !== "object" || item === null || !("type" in item) || !("text" in item)) return false;
        return item.type === "text" && typeof item.text === "string" && item.text.length > 0;
    });
}

test("the production Incur MCP stdio entrypoint is served through pinned Supergateway over Streamable HTTP", { timeout: 120_000 }, async (t) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "autodev-operation-supergateway-")));
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    const conversationId = "operation-supergateway-stdio";
    const conversationKey = createHash("sha256").update(conversationId.trim()).digest("hex").slice(0, 24);
    const client = new Client({
        name: "autodev-operation-supergateway-test",
        version: "1.0.0"
    });

    let transport: StreamableHTTPClientTransport | undefined;
    let gateway: ChildProcess | undefined;
    let backendPool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    t.after(async () => {
        try {
            await client.close().catch(() => undefined);
            await transport?.close().catch(() => undefined);
        } finally {
            try {
                await stopProcess(gateway);
            } finally {
                try {
                    await backendPool?.close();
                } finally {
                    rmSync(root, { recursive: true, force: true });
                }
            }
        }
    });

    const environment = {
        ...chatgptSupergatewayEnvironment(
            { home, codexHome, repositoryRoot: REPOSITORY_ROOT },
            REPOSITORY_ROOT,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin",
            { role: "orchestrator", coordinatorSession: conversationId }
        ),
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_DISABLE_KEYCHAIN: "1"
    };
    const operationGrants = { [MCP_SERVER_AUTODEV]: ["get-runtime-status"] };
    const surface = { role: "orchestrator", grants: operationGrants, reviewed: operationGrants };
    const catalogue = {
        [MCP_SERVER_AUTODEV]: {
            command: process.execPath,
            args: [AUTODEV_MCP_ENTRYPOINT]
        }
    };
    const port = await allocateLoopbackPort();
    const configPath = path.join(root, "supergateway.json");
    const poolConfigPath = path.join(root, "backend-pool.json");
    const apiKeyPath = path.join(root, "supergateway.key");
    const apiKey = "operation-supergateway-local-token";

    ensureLocalAdmission(codexHome);
    writeFileSync(apiKeyPath, apiKey + "\n", { mode: 0o600 });
    writeFileSync(configPath, renderChatgptSupergatewayConfig(catalogue, [surface], REPOSITORY_ROOT, { port, apiKeyFile: apiKeyPath }), {
        mode: 0o600
    });
    writeFileSync(poolConfigPath, renderChatgptBackendPoolConfig(catalogue, [surface], REPOSITORY_ROOT), { mode: 0o600 });

    const admission = createGatewayAdmission({
        repositoryRoot: REPOSITORY_ROOT,
        node: process.execPath,
        home,
        codexHome,
        catalogueWorkspace: REPOSITORY_ROOT,
        runtimeSource: path.join(REPOSITORY_ROOT, "runtime", "src"),
        backend(server, _repositoryRoot, _workspace, node) {
            assert.equal(server, MCP_SERVER_AUTODEV, "the fixture launches only the production AutoDev MCP server");
            return { command: node, args: [AUTODEV_MCP_ENTRYPOINT] };
        }
    });
    admitExternalWorkspace({
        codexHome,
        env: { HOME: home, CODEX_HOME: codexHome },
        conversationKey,
        role: "orchestrator",
        workspace: REPOSITORY_ROOT,
        admittedBy: "integration-test"
    });

    const parsedConfig = supergatewayConfigSchema.parse(JSON.parse(readFileSync(configPath, "utf8")));
    assert.deepEqual(
        Object.values(parsedConfig.mcpServers)
            .flatMap((server) => ("mcpServers" in server ? Object.values(server.mcpServers) : []))
            .flatMap(({ toolPrefix, tools }) => tools.map((tool) => toolPrefix + tool)),
        ["autodev__get-runtime-status"]
    );

    backendPool = await startChatgptBackendPool(JSON.parse(readFileSync(poolConfigPath, "utf8")), {
        gatewayEnv: environment,
        secretEnv: environment,
        admission
    });

    let logs = "";
    const executable = resolveSupergateway(path.join(REPOSITORY_ROOT, "runtime", "src"));
    gateway = spawn(executable, ["--config", configPath, "--exitWithProcess", String(process.pid)], {
        cwd: RUNTIME_ROOT,
        env: {
            ...environment,
            [CHATGPT_MCP_POOL_PORT_ENV]: String(backendPool.port),
            [CHATGPT_MCP_POOL_TOKEN_ENV]: backendPool.token
        },
        stdio: ["pipe", "pipe", "pipe"]
    });
    gateway.stdout?.on("data", (chunk: Buffer | string) => {
        logs = appendLog(logs, chunk);
    });
    gateway.stderr?.on("data", (chunk: Buffer | string) => {
        logs = appendLog(logs, chunk);
    });

    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
        if (gateway.exitCode !== null || gateway.signalCode !== null) {
            throw new Error(`Supergateway exited before readiness: ${logs}`);
        }
        try {
            const response = await fetch(`http://127.0.0.1:${port}/readyz`, {
                signal: AbortSignal.timeout(1000)
            });
            if (response.ok) {
                ready = true;
                break;
            }
        } catch {
            // Supergateway is still starting.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, `Supergateway did not become ready on port ${port}: ${logs}`);

    const endpoint = new URL(`http://127.0.0.1:${port}/orchestrator/mcp`);
    const unauthenticated = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    });
    assert.equal(unauthenticated.status, 401);

    transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { authorization: `Bearer ${apiKey}` } }
    });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.deepEqual(
        tools.tools.map((tool) => tool.name),
        ["autodev__get-runtime-status"]
    );

    const callParameters = {
        name: "autodev__get-runtime-status",
        arguments: {},
        _meta: { "openai/session": conversationId }
    } as Parameters<Client["callTool"]>[0];
    const result = await client.callTool(callParameters);
    assert.notEqual(result.isError, true, "the real Streamable HTTP route executed the canonical Incur operation");
    assert.ok(containsTextContent(result.content));
});
