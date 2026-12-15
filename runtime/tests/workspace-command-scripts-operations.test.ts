import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { CONTROL_API_OPERATIONS_PATH, WORKSPACE_CONFIG_SCHEMA } from "@simulatorlife/autodev-core";
import { WorkspaceCommandScriptsApprovalRepository } from "@simulatorlife/autodev-data/workspaces";
import { Cli, Mcp } from "incur";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { responseRecorder } from "./support/control-api-harness.ts";

const TOKEN = "s".repeat(64);
const WORKSPACE_ID = "owner/repo";
const OPERATION_NAME = "manage-workspace-command-scripts";
const OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${OPERATION_NAME}`;
const NAME_COLLATOR = new Intl.Collator("en");

test("workspace script approval contract is generated into the operator HTTP and MCP inventories", async () => {
    const operations = createAutoDevelopmentCli({ operatorActor: "workspace-operator" });
    const openapiResponse = await operations.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(openapiResponse.status, 200);
    const openapi = (await openapiResponse.json()) as { readonly paths?: Record<string, unknown> };
    assert.ok(Object.hasOwn(openapi.paths ?? {}, `/${OPERATION_NAME}`));

    const commands = Cli.toCommands.get(operations);
    assert.ok(commands);
    const tool = Mcp.collectTools(commands, []).find((candidate) => candidate.name === OPERATION_NAME);
    assert.ok(tool);
    assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}).toSorted(NAME_COLLATOR.compare), ["action", "checkoutPath", "workspaceId"]);
    assert.equal(tool.annotations?.readOnlyHint, false);

    const viewerCommands = Cli.toCommands.get(createAutoDevelopmentCli());
    assert.ok(viewerCommands);
    assert.ok(Mcp.collectTools(viewerCommands, []).every((candidate) => candidate.name !== OPERATION_NAME));
});

function request(method: string, actor: string, body: Record<string, unknown>): IncomingMessage {
    const headers: Record<string, string> = {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        "x-autodev-actor": actor
    };
    return Object.assign(Readable.from([JSON.stringify(body)]), { method, url: OPERATION_PATH, headers }) as IncomingMessage;
}

function configureControlApi(root: string): () => void {
    const previous = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS,
        codexHome: process.env.CODEX_HOME
    };
    process.env.AUTODEV_CONTROL_API_TOKEN = TOKEN;
    process.env.AUTODEV_CONTROL_VIEWERS = "workspace-viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "workspace-operator";
    process.env.CODEX_HOME = root;
    return () => {
        if (previous.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previous.token;
        if (previous.viewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previous.viewers;
        if (previous.operators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previous.operators;
        if (previous.codexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previous.codexHome;
    };
}

async function call(root: string, actor: string, body: Record<string, unknown>) {
    const response = responseRecorder();
    await didHandleControlApiRequest(request("POST", actor, body), response, new URL(OPERATION_PATH, "http://127.0.0.1").pathname, {
        repositoryRoot: root,
        codexHome: root
    });
    const envelope = JSON.parse(response.body || "{}") as {
        readonly data?: Record<string, unknown>;
        readonly error?: Record<string, unknown>;
    };
    return { status: response.statusCode, data: envelope.data, error: envelope.error };
}

function createTemporaryRoot(prefix: string): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(directory);
}

test("workspace script approval returns the same operation result through CLI, MCP and authenticated HTTP", async () => {
    const root = createTemporaryRoot("autodev-command-scripts-parity-");
    const checkout = path.join(root, "checkout");
    mkdirSync(checkout);
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
    writeFileSync(
        path.join(checkout, "autodev.jsonc"),
        JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts: { build: { description: "Build" } } } })
    );
    const restoreEnvironment = configureControlApi(root);
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        CODEX_HOME: root,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: root,
        AUTODEV_INTERNAL_REPO_ROOT: root,
        AUTODEV_XACPX_COORDINATOR_SESSION: "command-scripts-parity"
    };
    const cli = createAutoDevelopmentCli({ environment, operatorActor: "workspace-operator" });
    const input = { action: "approve", workspaceId: WORKSPACE_ID, checkoutPath: checkout };
    try {
        const chunks: string[] = [];
        let status = 0;
        await cli.serve([OPERATION_NAME, "--action", "approve", "--workspace-id", WORKSPACE_ID, "--checkout-path", checkout, "--json"], {
            exit: (code) => {
                status = code;
            },
            stdout: (chunk) => {
                chunks.push(chunk);
            }
        });
        assert.equal(status, 0);
        const cliEnvelope = JSON.parse(chunks.join("")) as {
            readonly ok?: boolean;
            readonly data?: Record<string, unknown>;
        } & Record<string, unknown>;
        const cliData = cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope;
        assert.ok(cliData);

        const mcpResponse = await cli.fetch(
            new Request("http://autodev.test/mcp", {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: OPERATION_NAME, arguments: input }
                })
            })
        );
        assert.equal(mcpResponse.status, 200);
        const mcpEnvelope = (await mcpResponse.json()) as {
            readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
        };
        const mcpText = mcpEnvelope.result?.content?.find((content) => content.type === "text")?.text;
        assert.ok(mcpText);
        const mcpData = JSON.parse(mcpText) as Record<string, unknown>;

        const http = await call(root, "workspace-operator", input);
        assert.equal(http.status, 200);
        assert.ok(http.data);

        const stableResult = ({ approvedAt: _approvedAt, ...data }: Record<string, unknown>) => data;
        assert.deepEqual(stableResult(cliData), stableResult(mcpData));
        assert.deepEqual(stableResult(mcpData), stableResult(http.data));
    } finally {
        restoreEnvironment();
        rmSync(root, { recursive: true, force: true });
    }
});

test("workspace script approval operation is operator-only, replaces the declared set, and revokes idempotently", async () => {
    const root = createTemporaryRoot("autodev-command-scripts-operation-");
    const checkout = path.join(root, "checkout");
    mkdirSync(checkout);
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ scripts: { build: "tsc", lint: "eslint ." } }));
    writeFileSync(
        path.join(checkout, "autodev.jsonc"),
        JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts: { build: { description: "Build", args: ["--fast"] } } } })
    );
    const restoreEnvironment = configureControlApi(root);
    const approvals = new WorkspaceCommandScriptsApprovalRepository(path.join(root, "workspaces", "command-script-approvals"));
    const input = { workspaceId: WORKSPACE_ID, checkoutPath: checkout };
    try {
        const viewer = await call(root, "workspace-viewer", { ...input, action: "approve" });
        assert.equal(viewer.status, 403);
        assert.equal(approvals.read(WORKSPACE_ID), null);

        const approved = await call(root, "workspace-operator", { ...input, action: "approve" });
        assert.equal(approved.status, 200);
        assert.deepEqual(approved.data, {
            action: "approve",
            workspaceId: WORKSPACE_ID,
            approvedAt: approvals.read(WORKSPACE_ID)?.approvedAt,
            scripts: ["build"]
        });
        assert.deepEqual(Object.keys(approvals.read(WORKSPACE_ID)?.scripts ?? {}), ["build"]);
        assert.deepEqual(approvals.read(WORKSPACE_ID)?.scripts.build?.args, ["--fast"]);

        writeFileSync(
            path.join(checkout, "autodev.jsonc"),
            JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts: { lint: { description: "Lint" } } } })
        );
        const replaced = await call(root, "workspace-operator", { ...input, action: "approve" });
        assert.equal(replaced.status, 200);
        assert.deepEqual(replaced.data?.scripts, ["lint"]);
        assert.deepEqual(Object.keys(approvals.read(WORKSPACE_ID)?.scripts ?? {}), ["lint"]);

        writeFileSync(
            path.join(checkout, "autodev.jsonc"),
            JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts: { deploy: { description: "Deploy" } } } })
        );
        const invalid = await call(root, "workspace-operator", { ...input, action: "approve" });
        assert.equal(invalid.status, 400);
        assert.deepEqual(Object.keys(approvals.read(WORKSPACE_ID)?.scripts ?? {}), ["lint"]);

        const revoked = await call(root, "workspace-operator", { workspaceId: WORKSPACE_ID, action: "revoke" });
        assert.equal(revoked.status, 200);
        assert.deepEqual(revoked.data, { action: "revoke", workspaceId: WORKSPACE_ID, revoked: true });
        assert.equal(approvals.read(WORKSPACE_ID), null);

        const alreadyRevoked = await call(root, "workspace-operator", { workspaceId: WORKSPACE_ID, action: "revoke" });
        assert.equal(alreadyRevoked.status, 200);
        assert.deepEqual(alreadyRevoked.data, { action: "revoke", workspaceId: WORKSPACE_ID, revoked: false });
    } finally {
        restoreEnvironment();
        rmSync(root, { recursive: true, force: true });
    }
});
