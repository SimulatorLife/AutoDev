import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID
} from "@simulatorlife/autodev-core";
import { z } from "zod";

import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { SESSION_GRANT_META_KEY, verifySessionGrant } from "../src/mcp/session-grant.ts";
import { createAutoDevelopmentControlCli } from "../src/operations/control-api.ts";
import { selectReadOnlyCodeGraphRole } from "../src/operations/workspace-code-graph.ts";
import { getDefaultExecutionContract, setExecutionContractForTests } from "../src/shared/execution-contract.ts";
import { mcpGatewayDirectory, readLocalAdmission } from "../src/shared/local-admission.ts";

const OPERATION_PATH = `/${CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_OPERATION_NAME}`;

function createWorkspaceCatalogFixture(directory: string, workspaces: readonly Record<string, unknown>[]) {
    const root = realpathSync(directory);
    const repository = path.join(root, "autodev-repo");
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    mkdirSync(path.join(repository, "config"), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(path.join(repository, "config", "workspaces.json"), JSON.stringify({ schema: "autodev-workspaces-v1", workspaces }, null, 2));
    return {
        root,
        repository,
        home,
        codexHome,
        environment: {
            HOME: home,
            CODEX_HOME: codexHome,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: repository,
            AUTODEV_INTERNAL_REPO_ROOT: repository,
            AUTODEV_XACPX_COORDINATOR_SESSION: "test-coordinator"
        } as NodeJS.ProcessEnv
    };
}

async function callOperation(
    environment: NodeJS.ProcessEnv,
    query: string,
    operatorActor: string | null = null
): Promise<{ status: number; body: Record<string, unknown> }> {
    const cli = createAutoDevelopmentControlCli({ environment, operatorActor });
    const response = await cli.fetch(new Request(`https://autodev.local${OPERATION_PATH}${query}`));
    const body = (await response.json()) as Record<string, unknown>;
    return { status: response.status, body };
}

test("get-workspace-code-graph-status returns no_checkout when localPath is missing and rejects unknown workspaces or caller paths", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-code-graph-status-"));
    const fixture = createWorkspaceCatalogFixture(directory.path, [
        {
            id: "owner/remote-only",
            baseBranch: "main",
            enabled: true,
            agentRoles: null
        }
    ]);

    const missingCheckout = await callOperation(fixture.environment, "?workspaceId=owner%2Fremote-only");
    assert.equal(missingCheckout.status, 200);
    assert.deepEqual(missingCheckout.body.data, {
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId: "owner/remote-only",
        state: "no_checkout",
        reason: "no_local_checkout",
        message: "This workspace has no configured local checkout path."
    });

    const unknownWorkspace = await callOperation(fixture.environment, "?workspaceId=owner%2Fmissing");
    assert.equal((unknownWorkspace.body.error as { code?: string }).code, "autodev_workspace_not_found");

    const callerPathRejected = await callOperation(fixture.environment, "?workspaceId=owner%2Fremote-only&localPath=%2Ftmp%2Fevil");
    assert.equal(callerPathRejected.status, 400);
});

test("get-workspace-code-graph-status returns role_policy_denied when no read-only role grants code-graph graph_status", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-code-graph-policy-"));
    const checkout = path.join(realpathSync(directory.path), "project");
    mkdirSync(path.join(checkout, ".git"), { recursive: true });
    const fixture = createWorkspaceCatalogFixture(directory.path, [
        {
            id: "owner/restricted",
            baseBranch: "main",
            enabled: true,
            agentRoles: ["worker"],
            localPath: checkout
        },
        {
            id: "owner/open",
            baseBranch: "main",
            enabled: true,
            agentRoles: null,
            localPath: checkout
        }
    ]);

    const restricted = await callOperation(fixture.environment, "?workspaceId=owner%2Frestricted");
    assert.equal(restricted.status, 200);
    assert.deepEqual(restricted.body.data, {
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId: "owner/restricted",
        state: "unavailable",
        reason: "role_policy_denied",
        message: "No read-only role is permitted to query code-graph status for this workspace."
    });

    const original = getDefaultExecutionContract();
    t.after(() => setExecutionContractForTests(null));
    setExecutionContractForTests({
        ...original,
        roles: {
            worker: {
                readOnly: false,
                mcp: ["code-graph"],
                mcpTools: { "code-graph": ["graph_status"] }
            },
            explorer: {
                readOnly: true,
                mcp: ["code-graph"],
                mcpTools: { "code-graph": ["find_symbols"] }
            }
        }
    });
    assert.equal(selectReadOnlyCodeGraphRole(null), null);

    const deniedByContract = await callOperation(fixture.environment, "?workspaceId=owner%2Fopen", "operator-1");
    assert.equal(deniedByContract.status, 200);
    assert.deepEqual(deniedByContract.body.data, {
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId: "owner/open",
        state: "unavailable",
        reason: "role_policy_denied",
        message: "No read-only role is permitted to query code-graph status for this workspace."
    });
});

test("get-workspace-code-graph-status returns gateway_not_installed and workspace_not_admitted cleanly", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-code-graph-admission-"));
    const root = realpathSync(directory.path);
    const checkout = path.join(root, "project");
    mkdirSync(path.join(checkout, ".git"), { recursive: true });
    const fixture = createWorkspaceCatalogFixture(directory.path, [
        {
            id: "owner/project",
            baseBranch: "main",
            enabled: true,
            agentRoles: null,
            localPath: checkout
        },
        {
            id: "owner/home-dir",
            baseBranch: "main",
            enabled: true,
            agentRoles: null,
            localPath: path.join(root, "home")
        }
    ]);

    const notInstalled = await callOperation(fixture.environment, "?workspaceId=owner%2Fproject");
    assert.equal(notInstalled.status, 200);
    assert.equal((notInstalled.body.data as { state?: string }).state, "unavailable");
    assert.equal((notInstalled.body.data as { reason?: string }).reason, "gateway_not_installed");

    ensureLocalAdmission(fixture.codexHome);
    writeFileSync(path.join(mcpGatewayDirectory(fixture.codexHome), "gateway.json"), JSON.stringify({ mcpPort: 41_999 }), { mode: 0o600 });

    const homeRefused = await callOperation(fixture.environment, "?workspaceId=owner%2Fhome-dir");
    assert.equal(homeRefused.status, 200);
    assert.equal((homeRefused.body.data as { state?: string }).state, "unavailable");
    assert.equal((homeRefused.body.data as { reason?: string }).reason, "workspace_not_admitted");
    assert.equal(JSON.stringify(homeRefused.body).includes(fixture.home), false);
});

test("get-workspace-code-graph-status queries the installed gateway with a signed grant, omits root, and preserves distinct states", async (t) => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-code-graph-live-"));
    const checkout = path.join(realpathSync(directory.path), "project");
    const checkoutAlias = path.join(realpathSync(directory.path), "project-alias");
    mkdirSync(path.join(checkout, ".git"), { recursive: true });
    symlinkSync(checkout, checkoutAlias);
    const fixture = createWorkspaceCatalogFixture(directory.path, [
        {
            id: "owner/project",
            baseBranch: "main",
            enabled: true,
            agentRoles: null,
            localPath: checkout
        },
        {
            id: "owner/project-alias",
            baseBranch: "main",
            enabled: true,
            agentRoles: null,
            localPath: checkoutAlias
        }
    ]);

    ensureLocalAdmission(fixture.codexHome);
    const admission = readLocalAdmission(fixture.codexHome);
    assert.ok(admission);

    const mockGateway: { payload: Record<string, unknown> } = { payload: {} };
    const observedGrants: Array<{ workspace: string; role: string }> = [];

    const httpServer = createServer(async (request: IncomingMessage, response: ServerResponse) => {
        if (request.url !== "/local/explorer/code-graph/mcp") {
            response.statusCode = 404;
            response.end();
            return;
        }
        if (request.headers.authorization !== `Bearer ${admission.key}`) {
            response.statusCode = 401;
            response.end();
            return;
        }
        const server = new McpServer({ name: "code-graph", version: "1.0.0" }, { capabilities: { tools: {} } });
        server.registerTool(
            "graph_status",
            {
                description: "Test graph_status",
                inputSchema: z.object({})
            },
            (_arguments, extra) => {
                const token = extra._meta?.[SESSION_GRANT_META_KEY];
                assert.equal(typeof token, "string");
                const claims = verifySessionGrant(admission.secret, token as string);
                assert.ok(claims);
                observedGrants.push({ workspace: claims.workspace, role: claims.role });
                return {
                    content: [{ type: "text", text: JSON.stringify(mockGateway.payload) }]
                };
            }
        );
        const transport = new StreamableHTTPServerTransport({});
        await server.connect(transport);
        await transport.handleRequest(request, response);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });
    const { port } = httpServer.address() as AddressInfo;
    writeFileSync(path.join(mcpGatewayDirectory(fixture.codexHome), "gateway.json"), JSON.stringify({ mcpPort: port }), { mode: 0o600 });

    // Ready state with full coverage, build timing, and absolute root omitted
    const readyPayload = {
        root: checkout,
        state: "ready",
        files: 128,
        analysis: {
            mode: "semantic",
            backend: "native",
            parserDegradedFiles: 1,
            nativeFilesUsed: 125,
            nativeFilesFellBack: 2,
            label: "native semantic analysis"
        },
        builtAt: "2026-12-21T00:10:00.000Z",
        buildMs: 2400,
        pendingChangedFiles: 0
    };
    mockGateway.payload = readyPayload;
    const ready = await callOperation(fixture.environment, "?workspaceId=owner%2Fproject");
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.body.data, {
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId: "owner/project",
        state: "ready",
        files: 128,
        analysis: readyPayload.analysis,
        builtAt: "2026-12-21T00:10:00.000Z",
        buildMs: 2400,
        pendingChangedFiles: 0
    });
    assert.equal(JSON.stringify(ready.body).includes(checkout), false);
    assert.deepEqual(observedGrants, [{ workspace: checkout, role: "explorer" }]);

    // Indexing state with progress and elapsed time
    mockGateway.payload = {
        root: checkout,
        state: "indexing",
        buildElapsedMs: 1450,
        progress: { current: 12, total: 100, activity: "parsing" }
    };
    const indexing = await callOperation(fixture.environment, "?workspaceId=owner%2Fproject");
    assert.equal(indexing.status, 200);
    assert.deepEqual(indexing.body.data, {
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId: "owner/project",
        state: "indexing",
        buildElapsedMs: 1450,
        progress: { current: 12, total: 100, activity: "parsing" }
    });

    // Refreshing state with pending changed files
    mockGateway.payload = {
        root: checkout,
        state: "refreshing",
        files: 128,
        pendingChangedFiles: 3,
        buildElapsedMs: 320
    };
    const refreshing = await callOperation(fixture.environment, "?workspaceId=owner%2Fproject");
    assert.equal(refreshing.status, 200);
    assert.equal((refreshing.body.data as { state?: string }).state, "refreshing");
    assert.equal((refreshing.body.data as { pendingChangedFiles?: number }).pendingChangedFiles, 3);

    // Failed state sanitizes absolute root out of failure message
    mockGateway.payload = {
        root: checkout,
        state: "failed",
        failure: {
            message: `Could not index ${checkout}/src/index.ts`,
            at: "2026-12-21T00:12:00.000Z"
        }
    };
    const failed = await callOperation(fixture.environment, "?workspaceId=owner%2Fproject");
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.body.data, {
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId: "owner/project",
        state: "failed",
        failure: {
            message: "Could not index <workspace>/src/index.ts",
            at: "2026-12-21T00:12:00.000Z"
        }
    });
    assert.equal(JSON.stringify(failed.body).includes(checkout), false);

    mockGateway.payload = {
        state: "failed",
        failure: {
            message: `Could not index ${checkout}/src/index.ts`,
            at: "2026-12-21T00:13:00.000Z"
        }
    };
    const failedWithoutReportedRoot = await callOperation(fixture.environment, "?workspaceId=owner%2Fproject-alias");
    assert.equal(failedWithoutReportedRoot.status, 200);
    assert.deepEqual(failedWithoutReportedRoot.body.data, {
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId: "owner/project-alias",
        state: "failed",
        failure: {
            message: "Could not index <workspace>/src/index.ts",
            at: "2026-12-21T00:13:00.000Z"
        }
    });
    assert.equal(JSON.stringify(failedWithoutReportedRoot.body).includes(checkout), false);
    assert.deepEqual(observedGrants.at(-1), { workspace: checkout, role: "explorer" });
});
