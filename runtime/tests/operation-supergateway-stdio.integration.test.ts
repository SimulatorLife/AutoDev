import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type ContentBlock, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { CONTROL_API_RUNTIME_SCHEMA_ID, controlApiRuntimeResponseSchema } from "@simulatorlife/autodev-core";
import { SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import { runCommand } from "@simulatorlife/autodev-data/subprocess";

import {
    chatgptSupergatewayEnvironment,
    renderChatgptBackendPoolConfig,
    renderChatgptSupergatewayConfig,
    supergatewayConfigSchema
} from "../src/config/render-chatgpt-supergateway.ts";
import { writeExecutionContractToFile } from "../src/config/render-execution-contract.ts";
import { describeMcpBackendStartupFailure, MCP_STARTUP_STDERR_LIMIT } from "../src/mcp/backend-startup-diagnostics.ts";
import { CHATGPT_MCP_POOL_PORT_ENV, CHATGPT_MCP_POOL_TOKEN_ENV, startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { preflightFailureKind, probeSupergateway, verifyApprovedMcpInventory } from "../src/mcp/chatgpt-supergateway-probe.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { WORKSPACE_CONTROL_SERVER, WORKSPACE_CONTROL_TOOLS } from "../src/mcp/workspace-control.ts";
import { runtimeModules, runtimeSourceTree } from "../src/platform/install-materializer.ts";
import { publishRuntimeSourceTree } from "../src/platform/install-runtime-closure.ts";
import { resolveSupergateway } from "../src/platform/mcp-gateway-service.ts";
import { runtimeTarget } from "../src/platform/runtime-files.ts";
import { didStopChild } from "../src/shared/bounded-wait.ts";
import { supergatewaySpawnCommand } from "../src/shared/executable-path.ts";
import {
    MCP_SERVER_AUTODEV,
    MCP_SERVER_CONTEXT7,
    MCP_SERVER_DELIVERY,
    WORKSPACE_GOAL_TOOL_NAMES,
    WORKSPACE_GOAL_TOOL_PREFIX
} from "../src/shared/tool-names.ts";
import { selectFixtureWorkspace } from "./support/external-workspace-store.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUNTIME_ROOT = fileURLToPath(new URL("..", import.meta.url));
/**
The canonical read-only operation the production AutoDev MCP exposes. It is
source-backed, so executing it proves the entrypoint runs its real operation
handlers rather than only advertising an inventory.
*/
const CANONICAL_RUNTIME_STATUS_OPERATION = "get-runtime-status";

function temporaryFixtureRoot(prefix: string): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(directory);
}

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

async function closeQuietly(close: () => Promise<void> | undefined): Promise<void> {
    try {
        await close?.();
    } catch {
        // A transport that already closed must not fail the assertions the test made about the stream.
    }
}

async function stopProcess(process: ChildProcess | undefined): Promise<void> {
    if (!process) return;
    const stopped = await didStopChild(process, { termGraceMs: 5000, killGraceMs: 1000 });
    assert.ok(stopped, "Supergateway fixture did not exit after SIGKILL.");
}

function materializeRuntimeSource(root: string): string {
    const runtimeSource = path.join(root, "runtime-source");
    const tree = runtimeSourceTree(REPOSITORY_ROOT, root, path.join(RUNTIME_ROOT, "node_modules"));
    // Match the installed layout, including executable assets outside runtime/src.
    for (const module of runtimeModules(REPOSITORY_ROOT)) {
        if (module.startsWith("runtime/src/")) continue;
        const target = runtimeTarget(module, root);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(path.join(REPOSITORY_ROOT, module)));
    }
    for (const [relativePath, content] of tree.files) {
        const target = path.join(runtimeSource, relativePath);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content);
    }
    symlinkSync(tree.nodeModules, path.join(runtimeSource, "node_modules"), "dir");
    return runtimeSource;
}

async function verifyCanonicalRuntimeStatus(client: Client, listedTools: readonly string[], metadata?: Record<string, unknown>): Promise<void> {
    assert.ok(
        listedTools.includes(CANONICAL_RUNTIME_STATUS_OPERATION),
        `the staged AutoDev MCP entrypoint must expose the canonical ${CANONICAL_RUNTIME_STATUS_OPERATION} read`
    );
    const canonicalRead = CallToolResultSchema.parse(
        await client.callTool({
            name: CANONICAL_RUNTIME_STATUS_OPERATION,
            arguments: {},
            _meta: metadata
        })
    );
    assert.notEqual(
        canonicalRead.isError,
        true,
        `the staged AutoDev MCP entrypoint must execute the canonical ${CANONICAL_RUNTIME_STATUS_OPERATION} read`
    );
    const canonicalData = canonicalRead.structuredContent;
    assert.ok(canonicalData, `the canonical ${CANONICAL_RUNTIME_STATUS_OPERATION} read must return structured operation data`);
    const canonicalStatus = controlApiRuntimeResponseSchema.parse(canonicalData);
    assert.equal(canonicalStatus.schema, CONTROL_API_RUNTIME_SCHEMA_ID, "the canonical read must return the canonical Runtime status envelope");
    assert.deepEqual(canonicalData, canonicalStatus, "the canonical read must return exactly the canonical Runtime status data");
    const canonicalText = canonicalRead.content.find((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text");
    assert.ok(canonicalText, "the canonical read must return a text block");
    assert.deepEqual(
        JSON.parse(canonicalText.text),
        canonicalData,
        "the canonical text envelope and the structured content must carry the same data"
    );
}

async function verifyStagedAutoDevelopmentInventory(
    command: string,
    arguments_: readonly string[],
    cwd: string,
    environment: Record<string, string>,
    expectedTools: readonly string[]
): Promise<Tool[]> {
    const client = new Client({ name: "staged-autodev-entrypoint-check", version: "1.0.0" });
    const transport = new StdioClientTransport({
        command,
        args: [...arguments_],
        cwd,
        env: environment,
        stderr: "pipe"
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk: Buffer | string) => {
        stderr = (stderr + String(chunk)).slice(-MCP_STARTUP_STDERR_LIMIT);
    });
    let tools: Tool[];
    try {
        try {
            await client.connect(transport, { timeout: 20_000 });
            ({ tools } = await client.listTools());
            assert.deepEqual(
                tools.map((tool) => tool.name).filter((name) => expectedTools.includes(name)),
                expectedTools,
                "the staged AutoDev MCP entrypoint must list its complete approved inventory"
            );
        } catch (error) {
            const name = error instanceof Error ? error.name : "UnknownError";
            const diagnostic = describeMcpBackendStartupFailure(stderr);
            // Do not attach raw child or transport error messages to startup diagnostics.
            assert.fail(`The staged AutoDev MCP entrypoint failed its stdio inventory check (${name}): ${diagnostic}`);
        }
        await verifyCanonicalRuntimeStatus(
            client,
            tools.map((tool) => tool.name)
        );
        return tools;
    } finally {
        await Promise.allSettled([client.close(), transport.close()]);
    }
}

test("Supergateway preflight identifies a missing backend without leaking its stderr", { timeout: 60_000 }, async (t) => {
    const root = temporaryFixtureRoot("autodev-operation-failure-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const failedScript = path.join(root, "failed.mjs");
    const healthyScript = path.join(root, "healthy.mjs");
    writeFileSync(failedScript, String.raw`process.stderr.write("Error [ERR_MODULE_NOT_FOUND]: fixture-secret-value\n"); process.exitCode = 1;`);
    writeFileSync(
        healthyScript,
        String.raw`
import { createInterface } from "node:readline";
createInterface({input: process.stdin}).on("line", (line) => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    const result = request.method === "initialize"
        ? { protocolVersion: request.params.protocolVersion, capabilities: {tools:{}}, serverInfo: {name:"fixture", version:"1"} }
        : { tools: [{ name:"search_docs", inputSchema:{type:"object"} }] };
    process.stdout.write(JSON.stringify({jsonrpc:"2.0", id:request.id, result}) + "\n");
});
`
    );
    const grants = { [MCP_SERVER_AUTODEV]: ["list-model-providers"], [MCP_SERVER_CONTEXT7]: ["search_docs"] };
    const catalogue = {
        [MCP_SERVER_AUTODEV]: { command: process.execPath, args: [failedScript] },
        [MCP_SERVER_CONTEXT7]: { command: process.execPath, args: [healthyScript] }
    };
    const role = "orchestrator";
    const configPath = path.join(root, "supergateway.json");
    const keyFile = path.join(root, "supergateway.key");
    const poolConfigPath = path.join(root, "backend-pool.json");
    writeFileSync(keyFile, "fixture-api-key\n", { mode: 0o600 });
    writeFileSync(
        configPath,
        renderChatgptSupergatewayConfig(catalogue, [{ role, grants, reviewed: grants }], REPOSITORY_ROOT, {
            port: await allocateLoopbackPort(),
            apiKeyFile: keyFile
        })
    );
    const routeKey = (server: string) => `${role}.${server}`;
    const poolConfig = {
        version: 1,
        surface: { primaryRole: role, servers: Object.fromEntries(Object.keys(grants).map((server) => [server, { [role]: routeKey(server) }])) },
        servers: Object.fromEntries(
            Object.entries(catalogue).map(([server, launch]) => [
                routeKey(server),
                {
                    kind: "stdio",
                    server,
                    ...launch,
                    cwd: root,
                    tools: grants[server as keyof typeof grants]
                }
            ])
        )
    };
    writeFileSync(poolConfigPath, JSON.stringify(poolConfig));
    const supergatewayExecutable = resolveSupergateway(path.join(RUNTIME_ROOT, "src"));
    await assert.rejects(
        probeSupergateway(supergatewayExecutable, configPath, {
            HOME: root,
            CODEX_HOME: root,
            PATH: process.env.PATH ?? "/usr/bin:/bin"
        }),
        (error: unknown) => {
            const diagnostic = preflightFailureKind(error);
            assert.match(diagnostic, /tool_inventory_mismatch/u);
            assert.match(diagnostic, /missing-namespaces=autodev/u);
            assert.match(diagnostic, /backend-startup=autodev:module-not-found/u);
            assert.doesNotMatch(diagnostic, /fixture-secret-value/u);
            return true;
        }
    );
});

const PLAYTEST_EPISODE_OUTPUT_PATHS = {
    "playtest.listEpisodes": ["properties", "page", "properties", "rows", "items"],
    "playtest.readEpisode": ["properties", "record"]
} as const;

function playtestEntryPathSchema(tools: readonly Tool[], toolName: keyof typeof PLAYTEST_EPISODE_OUTPUT_PATHS): unknown {
    const outputSchema = tools.find(({ name }) => name === toolName)?.outputSchema;
    assert.ok(outputSchema, `${toolName} must advertise an output schema`);
    const keys = [
        ...PLAYTEST_EPISODE_OUTPUT_PATHS[toolName],
        "properties",
        "launchReceipt",
        "anyOf",
        0,
        "properties",
        "attempts",
        "items",
        "properties",
        "result",
        "oneOf",
        0,
        "properties",
        "entryPath"
    ];
    return keys.reduce<unknown>((schema, key) => {
        assert.ok(schema && typeof schema === "object" && Object.hasOwn(schema, key), `${toolName} output schema is missing ${key}`);
        return (schema as Record<string | number, unknown>)[key];
    }, outputSchema);
}

function assertPortableEntryPathSchema(schema: unknown, toolName: string): void {
    assert.deepEqual(
        schema,
        { type: "string", maxLength: 2048, pattern: String.raw`^\/` },
        `${toolName} must advertise a standard entryPath pattern`
    );
}

test("[host] the deployed Runtime qualifies AutoDev, Delivery, and Playtesting through Supergateway", { timeout: 180_000 }, async (t) => {
    const root = realpathSync(temporaryDirectory(t, "autodev-operation-deployed-", { isReadOnlyTree: true }));
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    const publishGeneration = (shouldOmitDelivery = false): string => {
        publishRuntimeSourceTree(REPOSITORY_ROOT, codexHome, (nodeModules) => {
            const tree = runtimeSourceTree(REPOSITORY_ROOT, codexHome, nodeModules);
            if (!shouldOmitDelivery) return tree;
            const files = new Map(tree.files);
            assert.ok(files.delete("mcp/delivery-main.ts"), "the fault fixture must omit the staged Delivery entrypoint");
            return { ...tree, files };
        });
        return realpathSync(path.join(codexHome, "src"));
    };

    const runtimeSource = publishGeneration();
    writeExecutionContractToFile({
        subagentsDirectory: path.join(REPOSITORY_ROOT, SUBAGENTS_SOURCE),
        rootConfigPath: path.join(REPOSITORY_ROOT, ".rulesync", "mcp.jsonc"),
        contractPath: path.join(REPOSITORY_ROOT, "config", "execution-contract.json"),
        outputPath: path.join(codexHome, "config", "execution-contract.json")
    });
    const role = "orchestrator";
    const environment = {
        ...chatgptSupergatewayEnvironment(
            { home, codexHome, repositoryRoot: REPOSITORY_ROOT },
            REPOSITORY_ROOT,
            process.execPath,
            process.env.PATH ?? "/usr/bin:/bin",
            { role, coordinatorSession: "operation-deployed" }
        ),
        AUTODEV_HOME: path.join(home, ".autodev"),
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_DISABLE_KEYCHAIN: "1"
    };
    const expected = ["list-model-providers", "update-provider-routing"];
    let tools = await verifyStagedAutoDevelopmentInventory(
        process.execPath,
        [path.join(runtimeSource, "mcp", "autodev-main.ts")],
        REPOSITORY_ROOT,
        environment,
        expected
    );
    if (process.platform === "darwin") {
        ensureLocalAdmission(codexHome);
        const admission = createGatewayAdmission({
            repositoryRoot: REPOSITORY_ROOT,
            node: process.execPath,
            home,
            codexHome,
            catalogueWorkspace: REPOSITORY_ROOT,
            runtimeSource
        });
        const launch = admission.provision(MCP_SERVER_AUTODEV, role, REPOSITORY_ROOT, undefined, "external");
        tools = await verifyStagedAutoDevelopmentInventory(launch.command, launch.args, launch.cwd, { ...environment, ...launch.env }, expected);
    }

    const playtestTools = ["playtest.listEpisodes", "playtest.readEpisode"] as const;
    await t.test("both deployed Playtesting tools advertise portable entry paths", () => {
        for (const name of playtestTools) assertPortableEntryPathSchema(playtestEntryPathSchema(tools, name), name);
    });
    await t.test("the schema check rejects an unsupported format on each advertised entry path", () => {
        for (const name of playtestTools) {
            const tool = structuredClone(tools.find(({ name: toolName }) => toolName === name));
            assert.ok(tool);
            const schema = playtestEntryPathSchema([tool], name);
            assert.ok(schema && typeof schema === "object");
            Object.assign(schema, { format: "starts_with" });
            assert.throws(() => assertPortableEntryPathSchema(playtestEntryPathSchema([tool], name), name), {
                code: "ERR_ASSERTION",
                message: /must advertise a standard entryPath pattern/u
            });
        }
    });

    // The production admitted launcher uses macOS workspace confinement.
    if (process.platform !== "darwin") return;
    const grants = {
        [MCP_SERVER_AUTODEV]: [CANONICAL_RUNTIME_STATUS_OPERATION, ...expected, ...playtestTools],
        [MCP_SERVER_DELIVERY]: [
            "get_delivery",
            "get_pull_request",
            "open_pull_request",
            "review_pull_request",
            "answer_review_thread",
            "merge_pull_request"
        ]
    };
    const surfaces = [{ role, grants, reviewed: grants }];
    const configPath = path.join(root, "supergateway.json");
    const apiKeyFile = path.join(root, "supergateway.key");
    const localKeyFile = path.join(root, "supergateway-local.key");
    const local = { roles: surfaces, apiKeyFile: localKeyFile };
    writeFileSync(apiKeyFile, "fixture-external-key\n", { mode: 0o600 });
    writeFileSync(localKeyFile, "fixture-local-key\n", { mode: 0o600 });
    const port = await allocateLoopbackPort();
    const runInstalledProbe = (source: string) => {
        const launcher = path.join(source, "mcp", "launcher.ts");
        const catalogue = Object.fromEntries(Object.keys(grants).map((server) => [server, { command: process.execPath, args: [launcher, server] }]));
        writeFileSync(configPath, renderChatgptSupergatewayConfig(catalogue, surfaces, REPOSITORY_ROOT, { port, apiKeyFile }, undefined, local), {
            mode: 0o600
        });
        writeFileSync(path.join(root, "backend-pool.json"), renderChatgptBackendPoolConfig(catalogue, surfaces, REPOSITORY_ROOT, undefined, local), {
            mode: 0o600
        });
        return runCommand(process.execPath, [path.join(source, "mcp", "chatgpt-supergateway-probe.ts"), resolveSupergateway(source), configPath], {
            cwd: REPOSITORY_ROOT,
            env: environment,
            signal: t.signal,
            timeoutMs: 65_000,
            maxOutput: 64 * 1024
        });
    };

    await t.test("the installed preflight accepts the approved external and local inventories", async () => {
        const probe = await runInstalledProbe(runtimeSource);
        assert.equal(probe.status, 0, probe.stderr || probe.failure);
        assert.doesNotMatch(probe.stderr, /unknown format [^\n]*\/entryPath/iu);
    });
    await t.test("the installed preflight rejects a generation without the Delivery entrypoint", async () => {
        const probe = await runInstalledProbe(publishGeneration(true));
        assert.equal(probe.status, 1, probe.stderr || probe.failure);
        assert.match(probe.stderr, /tool_inventory_mismatch[^\n]*missing-namespaces=delivery[^\n]*backend-startup=delivery:module-not-found/u);
    });
});

test("the staged AutoDev and Delivery MCP inventories are served through pinned Supergateway", { timeout: 120_000 }, async (t) => {
    const root = temporaryFixtureRoot("autodev-operation-supergateway-");
    const runtimeSource = materializeRuntimeSource(root);
    const autodevEntrypoint = path.join(runtimeSource, "mcp", "autodev-main.ts");
    const deliveryLaunch = { command: process.execPath, args: [path.join(runtimeSource, "mcp", "launcher.ts"), MCP_SERVER_DELIVERY] };
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    const conversationId = "operation-supergateway-stdio";
    const conversationKey = createHash("sha256").update(conversationId.trim()).digest("hex").slice(0, 24);
    const client = new Client({
        name: "autodev-operation-supergateway-test",
        version: "1.0.0"
    });

    const resources: {
        transport?: StreamableHTTPClientTransport;
        gateway?: ChildProcess;
        backendPool?: Awaited<ReturnType<typeof startChatgptBackendPool>>;
    } = {};
    t.after(async () => {
        try {
            await closeQuietly(() => client.close());
            await closeQuietly(() => resources.transport?.close());
        } finally {
            try {
                await stopProcess(resources.gateway);
            } finally {
                try {
                    await resources.backendPool?.close();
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
    const operationGrants = {
        [MCP_SERVER_AUTODEV]: [CANONICAL_RUNTIME_STATUS_OPERATION, "list-model-providers", "update-provider-routing"],
        [MCP_SERVER_DELIVERY]: [
            "get_delivery",
            "get_pull_request",
            "open_pull_request",
            "review_pull_request",
            "answer_review_thread",
            "merge_pull_request"
        ]
    };
    const surface = { role: "orchestrator", grants: operationGrants, reviewed: operationGrants };
    const catalogue = {
        [MCP_SERVER_AUTODEV]: {
            command: process.execPath,
            args: [autodevEntrypoint]
        },
        [MCP_SERVER_DELIVERY]: deliveryLaunch
    };
    const port = await allocateLoopbackPort();
    const configPath = path.join(root, "supergateway.json");
    const poolConfigPath = path.join(root, "backend-pool.json");
    const apiKeyPath = path.join(root, "supergateway.key");
    const apiKey = "operation-supergateway-local-token";

    ensureLocalAdmission(codexHome);
    const approvalRoot = path.join(codexHome, "workspaces", "playtesting-approvals");
    assert.equal(existsSync(approvalRoot), false);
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
        runtimeSource,
        backend(server, _repositoryRoot, _workspace, node) {
            if (server === MCP_SERVER_DELIVERY) return deliveryLaunch;
            assert.equal(server, MCP_SERVER_AUTODEV);
            return { command: node, args: [autodevEntrypoint] };
        }
    });
    selectFixtureWorkspace({
        codexHome,
        conversationKey,
        role: "orchestrator",
        workspace: REPOSITORY_ROOT
    });

    const parsedConfig = supergatewayConfigSchema.parse(JSON.parse(readFileSync(configPath, "utf8")));
    const expectedPublishedToolNames = [
        `autodev__${CANONICAL_RUNTIME_STATUS_OPERATION}`,
        "autodev__list-model-providers",
        "autodev__update-provider-routing",
        ...operationGrants[MCP_SERVER_DELIVERY].map((tool) => `delivery__${tool}`),
        ...WORKSPACE_CONTROL_TOOLS.map((tool) => `${WORKSPACE_CONTROL_SERVER}__${tool}`),
        ...WORKSPACE_GOAL_TOOL_NAMES.map((tool) => `${WORKSPACE_GOAL_TOOL_PREFIX}${tool}`)
    ];
    assert.deepEqual(
        Object.values(parsedConfig.mcpServers)
            .flatMap((server) => ("mcpServers" in server ? Object.values(server.mcpServers) : []))
            .flatMap(({ toolPrefix, tools }) => tools.map((tool) => toolPrefix + tool)),
        expectedPublishedToolNames
    );

    const backendPool = await startChatgptBackendPool(JSON.parse(readFileSync(poolConfigPath, "utf8")), {
        gatewayEnv: environment,
        secretEnv: environment,
        admission
    });
    resources.backendPool = backendPool;

    const routeClient = new Client({ name: "autodev-role-route-check", version: "1.0.0" });
    const routeEndpoint = new URL(`http://127.0.0.1:${backendPool.port}/mcp/orchestrator.${MCP_SERVER_AUTODEV}`);
    const routeTransport = new StreamableHTTPClientTransport(routeEndpoint, {
        requestInit: { headers: { authorization: `Bearer ${backendPool.token}` } }
    });
    try {
        await routeClient.connect(routeTransport);
        const routeTools = await routeClient.listTools();
        const routeToolNames = routeTools.tools.map((tool) => tool.name);
        assert.deepEqual(
            routeToolNames,
            operationGrants[MCP_SERVER_AUTODEV],
            "the production role-scoped AutoDev route must list its complete approved inventory"
        );
        await verifyCanonicalRuntimeStatus(routeClient, routeToolNames, { "openai/session": conversationId });
        assert.equal(existsSync(approvalRoot), false, "MCP discovery must not initialize unrelated playtest approval storage");
    } finally {
        await closeQuietly(() => routeClient.close());
        await closeQuietly(() => routeTransport.close());
    }

    // A non-writable approval directory is valid for a provider-only MCP session.
    mkdirSync(path.dirname(approvalRoot), { recursive: true, mode: 0o700 });
    mkdirSync(approvalRoot, { mode: 0o500 });
    const approvalMode = statSync(approvalRoot).mode;
    // Node synthesizes mode bits on Windows; POSIX is the host where 0500
    // expresses the non-writable directory fixture.
    if (process.platform !== "win32") assert.equal(approvalMode & 0o777, 0o500);

    let logs = "";
    const executable = resolveSupergateway(path.join(REPOSITORY_ROOT, "runtime", "src"));
    const gatewayLaunch = supergatewaySpawnCommand(executable, ["--config", configPath, "--exitWithProcess", String(process.pid)]);
    const gateway = spawn(gatewayLaunch.command, gatewayLaunch.args, {
        cwd: RUNTIME_ROOT,
        env: {
            ...environment,
            [CHATGPT_MCP_POOL_PORT_ENV]: String(backendPool.port),
            [CHATGPT_MCP_POOL_TOKEN_ENV]: backendPool.token
        },
        stdio: ["pipe", "pipe", "pipe"]
    });
    resources.gateway = gateway;
    const recordLog = (chunk: Buffer | string): void => {
        logs = (logs + String(chunk)).slice(-MCP_STARTUP_STDERR_LIMIT);
    };
    gateway.stdout?.on("data", recordLog);
    gateway.stderr?.on("data", recordLog);

    let isReady = false;
    const readinessDeadline = Date.now() + 30_000;
    while (!isReady && Date.now() < readinessDeadline) {
        if (gateway.exitCode !== null || gateway.signalCode !== null) {
            throw new Error(`Supergateway exited before readiness: ${logs}`);
        }
        try {
            const requestTimeout = Math.max(1, Math.min(1000, readinessDeadline - Date.now()));
            const response = await fetch(`http://127.0.0.1:${port}/readyz`, {
                signal: AbortSignal.timeout(requestTimeout)
            });
            if (response.ok) {
                isReady = true;
                break;
            }
        } catch {
            // Supergateway is still starting.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(isReady, `Supergateway did not become ready on port ${port}: ${logs}`);

    const [publishedSurface] = Object.values(parsedConfig.mcpServers);
    assert.ok(publishedSurface && "mcpServers" in publishedSurface);
    const endpoint = new URL(`http://127.0.0.1:${port}${publishedSurface.path}${publishedSurface.streamableHttpPath}`);
    const unauthenticated = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    });
    assert.equal(unauthenticated.status, 401);

    const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { authorization: `Bearer ${apiKey}` } }
    });
    resources.transport = transport;
    await client.connect(transport);
    await verifyApprovedMcpInventory(client, expectedPublishedToolNames, `${WORKSPACE_CONTROL_SERVER}__`);
    assert.equal(statSync(approvalRoot).mode, approvalMode, "gateway discovery must not chmod the approval root");
    const delivery = CallToolResultSchema.parse(
        await client.callTool({
            name: "delivery__get_delivery",
            arguments: {},
            _meta: { "openai/session": conversationId }
        })
    );
    assert.notEqual(delivery.isError, true);
    const deliveryText = delivery.content[0];
    assert.ok(deliveryText?.type === "text");
    assert.equal(JSON.parse(deliveryText.text).delivery, "local");
});
