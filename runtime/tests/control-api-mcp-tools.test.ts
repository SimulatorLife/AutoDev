import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCP_TOOL_INVENTORY_OPERATION_NAME,
    CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
    CONTROL_API_OPERATIONS_PATH,
    controlApiMcpToolInventoryResponseSchema,
    type McpToolInventoryRole
} from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { responseBody, responseRecorder } from "./support/control-api-harness.ts";
import { EXECUTION_PARITY_FIXTURE_GROUPS } from "./support/operation-execution-parity-fixtures.ts";
import { callIncurMcpTool } from "./support/incur-mcp-client.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVICE_TOKEN = "i".repeat(64);
const OPERATOR_ACTOR = "mcp-tool-inventory-operator";
const VIEWER_ACTOR = "mcp-tool-inventory-viewer";
const MCP_TOOL_INVENTORY_OPERATION_PATH = CONTROL_API_OPERATIONS_PATH + "/" + CONTROL_API_MCP_TOOL_INVENTORY_OPERATION_NAME;
const MCP_CATALOG_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`;
type DiscoverMcpServerTools = (codexHome: string, role: string, server: string) => Promise<Pick<McpToolInventoryRole, "status" | "reason" | "tools">>;

function request(method: string, url: string, actor = OPERATOR_ACTOR, serviceToken: string | null = SERVICE_TOKEN): IncomingMessage {
    return Object.assign(Readable.from([]), {
        method,
        url,
        headers: {
            host: "127.0.0.1",
            ...(serviceToken !== null && { authorization: "Bearer " + serviceToken }),
            "x-autodev-actor": actor
        }
    }) as unknown as IncomingMessage;
}

function harness(
    codexHome: string,
    discoverMcpServerTools?: DiscoverMcpServerTools
): {
    readonly restore: () => void;
    readonly call: (
        method: string,
        url: string,
        actor?: string,
        serviceToken?: string | null
    ) => Promise<{ status: number; body: Record<string, unknown> | null }>;
} {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    const previousViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = OPERATOR_ACTOR;
    process.env.AUTODEV_CONTROL_VIEWERS = VIEWER_ACTOR;
    return {
        restore: () => {
            if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
            else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
            if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
            else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
            if (previousViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
            else process.env.AUTODEV_CONTROL_VIEWERS = previousViewers;
        },
        call: async (method, url, actor = OPERATOR_ACTOR, serviceToken = SERVICE_TOKEN) => {
            const response = responseRecorder();
            const queryIndex = url.indexOf("?");
            const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex);
            await didHandleControlApiRequest(request(method, url, actor, serviceToken), response, pathname, {
                repositoryRoot: REPOSITORY_ROOT,
                codexHome,
                operationsCliFactory: (environment, authenticatedActor) =>
                    createAutoDevelopmentCli({
                        environment,
                        operatorActor: authenticatedActor.role === "operator" ? authenticatedActor.actor : null,
                        ...(discoverMcpServerTools && {
                            mcpToolInventory: { discoverServerTools: discoverMcpServerTools }
                        })
                    })
            });
            const envelope = responseBody(response);
            const body = (envelope?.data as Record<string, unknown> | undefined) ?? envelope;
            return { status: response.statusCode, body };
        }
    };
}

function emptyCodexHome(): { readonly codexHome: string; remove(): void } {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-mcp-tools-"));
    return { codexHome: path.join(root, ".codex"), remove: () => rmSync(root, { recursive: true, force: true }) };
}

test("Control API discovers the live MCP tool inventory only on role surfaces that declare the server", async () => {
    const home = emptyCodexHome();
    const requested: string[] = [];
    const discoverServerTools: DiscoverMcpServerTools = async (codexHome, role, server) => {
        assert.equal(codexHome, home.codexHome);
        assert.equal(server, "lsp");
        requested.push(role);
        return {
            status: "observed",
            reason: null,
            tools: [
                {
                    name: "lsp_hover",
                    description: "Inspect a symbol.",
                    descriptionTruncated: false,
                    inputSchema: { type: "object", properties: { line: { type: "integer" } } },
                    outputSchema: null,
                    annotations: { readOnlyHint: true },
                    annotationsTruncated: false,
                    schemaTruncated: false
                }
            ]
        };
    };
    const h = harness(home.codexHome, discoverServerTools);
    try {
        const catalogue = await h.call("GET", MCP_CATALOG_OPERATION_PATH);
        assert.equal(catalogue.status, 200);
        const server = (catalogue.body?.servers as { readonly name: string; readonly roles: readonly string[] }[]).find(
            (entry) => entry.name === "lsp"
        );
        assert.ok(server);
        assert.ok(server.roles.length > 0);

        const read = await h.call("GET", MCP_TOOL_INVENTORY_OPERATION_PATH + "?server=lsp", VIEWER_ACTOR);
        assert.equal(read.status, 200);
        const parsed = controlApiMcpToolInventoryResponseSchema.safeParse(read.body);
        assert.equal(parsed.success, true);
        if (!parsed.success) return;
        assert.equal(parsed.data.schema, CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID);
        assert.equal(parsed.data.server, "lsp");
        assert.equal(parsed.data.coverage, "complete");
        assert.equal(parsed.data.roles.length, server.roles.length);
        assert.deepEqual(
            parsed.data.roles.map((entry) => entry.role),
            server.roles
        );
        assert.deepEqual(requested, server.roles);
        assert.deepEqual(parsed.data.roles[0]?.tools[0]?.annotations, { readOnlyHint: true });

        const operation = EXECUTION_PARITY_FIXTURE_GROUPS["MCP inventory parity"]![0]!;
        const cli = createAutoDevelopmentCli({
            operatorActor: OPERATOR_ACTOR,
            environment: {
                ...process.env,
                CODEX_HOME: home.codexHome,
                AUTODEV_AGENT_ROLE: "orchestrator",
                AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
                AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
                AUTODEV_XACPX_COORDINATOR_SESSION: "mcp-tool-inventory-parity"
            },
            mcpToolInventory: { discoverServerTools }
        });
        const cliOutput: string[] = [];
        let cliExitCode = 0;
        requested.length = 0;
        await cli.serve([operation, "--server", "lsp", "--json"], {
            exit: (code) => {
                cliExitCode = code;
            },
            stdout: (chunk) => {
                cliOutput.push(chunk);
            }
        });
        assert.equal(cliExitCode, 0, "CLI executes the canonical MCP inventory operation");
        const cliEnvelope = JSON.parse(cliOutput.join("")) as { readonly data?: unknown };
        const cliData = cliEnvelope.data ?? cliEnvelope;
        assert.deepEqual(requested, server.roles, "CLI discovers every declared MCP role");
        const stableInventory = (value: unknown): unknown => {
            assert.ok(typeof value === "object" && value !== null);
            const result = { ...(value as Record<string, unknown>) };
            delete result.observedAt;
            return result;
        };
        assert.deepEqual(stableInventory(cliData), stableInventory(parsed.data), "CLI matches the authenticated HTTP result");

        requested.length = 0;
        const mcpResult = await callIncurMcpTool(cli, operation, { server: "lsp" });
        assert.notEqual(mcpResult.isError, true, "MCP executes the canonical inventory operation");
        const mcpData = mcpResult.structuredContent ?? JSON.parse(mcpResult.content?.find((block) => typeof block.text === "string")?.text ?? "null");
        assert.deepEqual(requested, server.roles, "MCP discovers every declared MCP role");
        assert.deepEqual(stableInventory(mcpData), stableInventory(parsed.data), "MCP matches the authenticated HTTP result");
    } finally {
        h.restore();
        home.remove();
    }
});

test("Control API keeps unavailable, unknown-server, invalid-input, and read-only outcomes distinct", async () => {
    const home = emptyCodexHome();
    let discoveryCalls = 0;
    const h = harness(home.codexHome, async () => {
        discoveryCalls += 1;
        return { status: "unavailable", reason: "gateway_unavailable", tools: [] };
    });
    try {
        const unavailable = await h.call("GET", MCP_TOOL_INVENTORY_OPERATION_PATH + "?server=lsp");
        assert.equal(unavailable.status, 200);
        assert.equal(unavailable.body?.coverage, "unavailable");
        assert.equal(unavailable.body?.observedAt, null);
        assert.ok(discoveryCalls > 0);

        discoveryCalls = 0;
        const unknown = await h.call("GET", MCP_TOOL_INVENTORY_OPERATION_PATH + "?server=not-configured");
        assert.equal(unknown.status, 404);
        assert.equal(discoveryCalls, 0);

        const invalid = await h.call("GET", MCP_TOOL_INVENTORY_OPERATION_PATH + "?server=bad%2Fname");
        assert.equal(invalid.status, 400);
        assert.equal(discoveryCalls, 0);

        const unauthenticated = await h.call("GET", MCP_TOOL_INVENTORY_OPERATION_PATH + "?server=lsp", OPERATOR_ACTOR, null);
        assert.equal(unauthenticated.status, 401);
        assert.equal(discoveryCalls, 0);

        const write = await h.call("POST", MCP_TOOL_INVENTORY_OPERATION_PATH + "?server=lsp");
        assert.equal(write.status, 405);
        assert.equal(discoveryCalls, 0);
    } finally {
        h.restore();
        home.remove();
    }
});
