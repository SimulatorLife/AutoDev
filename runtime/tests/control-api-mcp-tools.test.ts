import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
    controlApiMcpToolInventoryResponseSchema,
    type McpToolInventoryRole
} from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { responseBody, responseRecorder } from "./support/control-api-harness.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVICE_TOKEN = "i".repeat(64);
const OPERATOR_ACTOR = "mcp-tool-inventory-operator";
type DiscoverMcpServerTools = (codexHome: string, role: string, server: string) => Promise<Pick<McpToolInventoryRole, "status" | "reason" | "tools">>;

function request(method: string, url: string): IncomingMessage {
    return Object.assign(Readable.from([]), {
        method,
        url,
        headers: {
            host: "127.0.0.1",
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": OPERATOR_ACTOR
        }
    }) as unknown as IncomingMessage;
}

function harness(
    codexHome: string,
    discoverMcpServerTools?: DiscoverMcpServerTools
): {
    readonly restore: () => void;
    readonly call: (method: string, url: string) => Promise<{ status: number; body: Record<string, unknown> | null }>;
} {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = OPERATOR_ACTOR;
    return {
        restore: () => {
            if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
            else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
            if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
            else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
        },
        call: async (method, url) => {
            const response = responseRecorder();
            const queryIndex = url.indexOf("?");
            const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex);
            await didHandleControlApiRequest(request(method, url), response, pathname, {
                repositoryRoot: REPOSITORY_ROOT,
                codexHome,
                ...(discoverMcpServerTools && { discoverMcpServerTools })
            });
            return { status: response.statusCode, body: responseBody(response) };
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
    const h = harness(home.codexHome, async (codexHome, role, server) => {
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
    });
    try {
        const catalogue = await h.call("GET", "/control/mcps");
        assert.equal(catalogue.status, 200);
        const server = (catalogue.body?.servers as { readonly name: string; readonly roles: readonly string[] }[]).find(
            (entry) => entry.name === "lsp"
        );
        assert.ok(server);
        assert.ok(server.roles.length > 0);

        const read = await h.call("GET", "/control/mcp-tool-inventory/lsp");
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
    } finally {
        h.restore();
        home.remove();
    }
});

test("Control API keeps unavailable, unknown-server, and read-only outcomes distinct", async () => {
    const home = emptyCodexHome();
    let discoveryCalls = 0;
    const h = harness(home.codexHome, async () => {
        discoveryCalls += 1;
        return { status: "unavailable", reason: "gateway_unavailable", tools: [] };
    });
    try {
        const unavailable = await h.call("GET", "/control/mcp-tool-inventory/lsp");
        assert.equal(unavailable.status, 200);
        assert.equal(unavailable.body?.coverage, "unavailable");
        assert.equal(unavailable.body?.observedAt, null);
        assert.ok(discoveryCalls > 0);

        discoveryCalls = 0;
        const unknown = await h.call("GET", "/control/mcp-tool-inventory/not-configured");
        assert.equal(unknown.status, 404);
        assert.equal(discoveryCalls, 0);

        const write = await h.call("POST", "/control/mcp-tool-inventory/lsp");
        assert.equal(write.status, 405);
        assert.equal(discoveryCalls, 0);
    } finally {
        h.restore();
        home.remove();
    }
});
