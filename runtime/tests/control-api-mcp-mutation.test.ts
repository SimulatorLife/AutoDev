import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { CONTROL_API_OPERATIONS_PATH } from "../src/control-api/operations.ts";
import { getOperationHistory } from "../src/control-api/operation-audit.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import {
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME,
    controlApiMcpServerPatchResponseSchema,
    type ControlApiMcpServerPatchResponse
} from "@simulatorlife/autodev-core";
import { responseBody, responseRecorder } from "./support/control-api-harness.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVICE_TOKEN = "m".repeat(64);
const OPERATOR_ACTOR = "mcp-mutation-operator";
const VIEWER_ACTOR = "mcp-mutation-viewer";

/**
The canonical declaration the write starts from.

It is the repository's own declaration, because the roles the projection is
rendered against name the servers it declares, and a declaration that left
one of them out would fail to render. A comment is added so the write has a
comment to preserve.
*/
const DECLARATION = readFileSync(path.join(REPOSITORY_ROOT, ".rulesync", "mcp.jsonc"), "utf8").replace(/^\{/u, "{\n  // The shared declaration.");

function request(method: string, url: string, body?: unknown, actor = OPERATOR_ACTOR): IncomingMessage {
    const payload = body === undefined ? "" : JSON.stringify(body);
    return Object.assign(Readable.from([payload]), {
        method,
        url,
        headers: {
            host: "127.0.0.1",
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": actor,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload))
        }
    }) as unknown as IncomingMessage;
}

/**
A repository root and a Codex home.

The projection is generated from the declaration by RuleSync and applied to
the Codex home, so the fixture carries the repository's own declaration,
permission policy, role declarations and configuration: they are what the
projection is read from. The role declarations live in `.rulesync/subagents`,
because the permission policy is rendered against the roles.
*/
/**
The temporary roots this file created, removed when the file's tests end.

A fixture that makes a directory owns it: nothing outside this file reads it,
and a test run leaves the temporary directory as it found it.
*/
const createdRoots: string[] = [];

test.after(() => {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
});

function fixture(declaration: string = DECLARATION): {
    readonly repositoryRoot: string;
    readonly codexHome: string;
} {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-mcp-mutation-"));
    createdRoots.push(root);
    const repositoryRoot = path.join(root, "repo");
    const codexHome = path.join(root, "codex");
    mkdirSync(path.join(repositoryRoot, ".rulesync"), { recursive: true });
    writeFileSync(path.join(repositoryRoot, ".rulesync", "mcp.jsonc"), declaration, "utf8");
    cpSync(path.join(REPOSITORY_ROOT, ".rulesync", "permissions.jsonc"), path.join(repositoryRoot, ".rulesync", "permissions.jsonc"));
    cpSync(path.join(REPOSITORY_ROOT, ".rulesync", "subagents"), path.join(repositoryRoot, ".rulesync", "subagents"), { recursive: true });
    cpSync(path.join(REPOSITORY_ROOT, "config"), path.join(repositoryRoot, "config"), { recursive: true });
    // RuleSync is a repository dependency, so the projection is generated with
    // the repository's own copy of it.
    symlinkSync(path.join(REPOSITORY_ROOT, "node_modules"), path.join(repositoryRoot, "node_modules"), "dir");
    return { repositoryRoot, codexHome };
}

/**
The credential the Control API requires, installed for the duration of the
request and removed again afterwards.
*/
async function withControlApiCredential<T>(run: () => Promise<T>): Promise<T> {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    const previousViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = OPERATOR_ACTOR;
    process.env.AUTODEV_CONTROL_VIEWERS = VIEWER_ACTOR;
    try {
        return await run();
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
        if (previousViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previousViewers;
    }
}

async function call(
    method: string,
    url: string,
    options: { readonly repositoryRoot: string; readonly codexHome: string },
    body?: unknown,
    actor = OPERATOR_ACTOR
): Promise<{ statusCode: number; body: Record<string, unknown> | null }> {
    const response = responseRecorder();
    await withControlApiCredential(async () => {
        await didHandleControlApiRequest(request(method, url, body, actor), response, url, options);
    });
    return {
        statusCode: response.statusCode,
        body: (() => {
            const payload = responseBody(response) as Record<string, unknown> | null;
            return payload?.ok === true && typeof payload.data === "object" && payload.data !== null
                ? (payload.data as Record<string, unknown>)
                : payload;
        })()
    };
}

function operationEnvironment(options: { readonly repositoryRoot: string; readonly codexHome: string }): NodeJS.ProcessEnv {
    return {
        ...process.env,
        HOME: path.dirname(options.codexHome),
        CODEX_HOME: options.codexHome,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: options.repositoryRoot,
        AUTODEV_INTERNAL_REPO_ROOT: options.repositoryRoot,
        AUTODEV_XACPX_COORDINATOR_SESSION: "mcp-mutation-parity"
    };
}

async function cliResult(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    argv: string[]
): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    let status = 0;
    await cli.serve(argv, {
        exit: (code) => {
            status = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    return { output: chunks.join(""), status };
}

function comparableMutationResult(result: ControlApiMcpServerPatchResponse): ControlApiMcpServerPatchResponse {
    return {
        ...result,
        reconciliation: {
            ...result.reconciliation,
            status: {
                ...result.reconciliation.status,
                // Each isolated fixture writes its projection at a different
                // wall-clock instant; the resulting policy and generations
                // remain the same.
                lastObservationAt: null
            }
        }
    };
}

test("the MCP catalog carries the revision a write is compared against", async () => {
    const options = fixture();
    const result = await call("GET", `/control/operations/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`, options);
    assert.equal(result.statusCode, 200);
    assert.equal(result.body?.schema, "autodev-control-mcps-v3");
    // The revision is the handle the write compares against, so it is present
    // and it is a digest rather than a counter.
    assert.match(String(result.body?.revision), /^[a-f0-9]{64}$/u);
});

test("retired MCP collection and PATCH routes return 404", async () => {
    const options = fixture();
    const catalog = await call("GET", "/control/mcps", options);
    assert.equal(catalog.statusCode, 404);
    assert.equal((catalog.body?.error as { code?: string } | undefined)?.code, "autodev_control_api_unknown_path");

    const mutation = await call("PATCH", "/control/mcps/lsp", options, {
        expectedRevision: "a".repeat(64),
        launch: { url: "https://unused.example.test/mcp" }
    });
    assert.equal(mutation.statusCode, 404);
    assert.equal((mutation.body?.error as { code?: string } | undefined)?.code, "autodev_control_api_unknown_path");
});

test("MCP server mutation returns the same canonical result through CLI, MCP tools/call, and the authenticated HTTP gateway", async () => {
    const name = "openaiDeveloperDocs";
    const expectedRevision = createHash("sha256").update(DECLARATION, "utf8").digest("hex");
    const launch = { url: "https://parity.example.test/mcp" };
    const input = { name, expectedRevision, launch };

    const cliFixture = fixture();
    const cli = createAutoDevelopmentCli({
        environment: operationEnvironment(cliFixture),
        operatorActor: OPERATOR_ACTOR
    });
    const cliOutput = await cliResult(cli, [
        CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME,
        "--name",
        name,
        "--expected-revision",
        expectedRevision,
        "--launch",
        JSON.stringify(launch),
        "--json"
    ]);
    assert.equal(cliOutput.status, 0, cliOutput.output);
    const cliEnvelope = JSON.parse(cliOutput.output) as { readonly ok?: boolean; readonly data?: unknown };
    const cliData = controlApiMcpServerPatchResponseSchema.parse(cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope);

    const mcpFixture = fixture();
    const mcpCli = createAutoDevelopmentCli({
        environment: operationEnvironment(mcpFixture),
        operatorActor: OPERATOR_ACTOR
    });
    const mcpResponse = await mcpCli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME, arguments: input }
            })
        })
    );
    assert.equal(mcpResponse.status, 200);
    const mcpEnvelope = (await mcpResponse.json()) as {
        readonly result?: {
            readonly isError?: boolean;
            readonly content?: readonly { readonly type?: string; readonly text?: string }[];
        };
    };
    assert.notEqual(mcpEnvelope.result?.isError, true);
    const mcpText = mcpEnvelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(mcpText);
    const mcpData = controlApiMcpServerPatchResponseSchema.parse(JSON.parse(mcpText));

    const gatewayFixture = fixture();
    const gatewayResult = await call("PATCH", `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`, gatewayFixture, input);
    assert.equal(gatewayResult.statusCode, 200);
    const gatewayData = controlApiMcpServerPatchResponseSchema.parse(gatewayResult.body);

    assert.deepEqual(comparableMutationResult(cliData), comparableMutationResult(gatewayData));
    assert.deepEqual(comparableMutationResult(mcpData), comparableMutationResult(gatewayData));
    assert.equal(gatewayData.name, name);
    assert.equal(gatewayData.target, "codexcli");
    assert.equal(gatewayData.changed, true);
    assert.equal(gatewayData.launch.url, launch.url);
});

test("a canonical MCP write changes the gateway backend and the applied configuration", async () => {
    const options = fixture();
    const catalog = await call("GET", `/control/operations/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`, options);
    const revision = String(catalog.body?.revision);

    // The gateway owns the backends it serves, so a write names a remote
    // backend rather than a process a client could launch itself.
    const result = await call("PATCH", `/control/operations/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`, options, {
        name: "openaiDeveloperDocs",
        expectedRevision: revision,
        launch: { url: "https://other.test/mcp" }
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body?.schema, "autodev-control-mcp-server-patch-v2");
    assert.equal(result.body?.name, "openaiDeveloperDocs");
    assert.equal(result.body?.target, "codexcli");
    assert.equal(result.body?.changed, true);
    assert.notEqual(result.body?.revision, revision);

    // The canonical declaration carries the new backend, and the target's own
    // approval mode survived the write.
    const declaration = readFileSync(path.join(options.repositoryRoot, ".rulesync", "mcp.jsonc"), "utf8");
    assert.match(declaration, /https:\/\/other\.test\/mcp/u);
    assert.match(declaration, /"default_tools_approval_mode": "approve"/u);
    // The comment outside the edited entry is still there.
    assert.match(declaration, /The shared declaration\./u);
    // The registration a client reads is the gateway-facing adapter, never the
    // backend the gateway reaches.
    assert.doesNotMatch(declaration, /"url": "https:\/\/other\.test\/mcp"[\s\S]{0,80}"command"/u);

    // The applied configuration is the new one, not the one that was declared
    // before the write.
    const catalogue = JSON.parse(readFileSync(path.join(options.codexHome, "provider-runtime", "mcp-servers.json"), "utf8")) as Record<
        string,
        { url?: string }
    >;
    assert.equal(catalogue.openaiDeveloperDocs?.url, "https://other.test/mcp");

    // The runtime observed what it published, so the two agree.
    const reconciliation = result.body?.reconciliation as {
        status: { convergence: string };
    };
    assert.equal(reconciliation.status.convergence, "converged");
});

test("a canonical MCP write cannot give a client a process of its own", async () => {
    const options = fixture();
    const catalog = await call("GET", `/control/operations/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`, options);
    const result = await call("PATCH", `/control/operations/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`, options, {
        name: "lsp",
        expectedRevision: String(catalog.body?.revision),
        launch: { command: "node", args: ["server.js"] }
    });
    // The gateway launches the servers it confines, so a declaration of a
    // process is refused rather than projected into a client configuration.
    assert.equal(result.statusCode, 400);
    assert.equal((result.body?.error as { code?: string } | undefined)?.code, "autodev_control_mcp_invalid_declaration");
    const declaration = readFileSync(path.join(options.repositoryRoot, ".rulesync", "mcp.jsonc"), "utf8");
    assert.doesNotMatch(declaration, /"command": "node"/u);
});

test("a canonical MCP write is refused when the declaration changed since it was read", async () => {
    const options = fixture();
    const catalog = await call("GET", `/control/operations/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`, options);
    const revision = String(catalog.body?.revision);

    // Another writer changes the declaration first.
    const declarationPath = path.join(options.repositoryRoot, ".rulesync", "mcp.jsonc");
    writeFileSync(declarationPath, `${DECLARATION}\n`, "utf8");

    const result = await call("PATCH", `/control/operations/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`, options, {
        name: "lsp",
        expectedRevision: revision,
        launch: { command: "node" }
    });
    // The write was decided on an older declaration, so it is refused rather
    // than applied over the newer one.
    assert.equal(result.statusCode, 409);
    assert.equal((result.body?.error as { code?: string } | undefined)?.code, "autodev_control_mcp_revision_conflict");
    // The declaration the other writer left is untouched.
    assert.match(readFileSync(declarationPath, "utf8"), /"command": "bash"/u);
});

test("a canonical MCP write is refused for a body that is not a launch configuration", async () => {
    const options = fixture();
    const catalog = await call("GET", `/control/operations/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`, options);
    const result = await call("PATCH", `/control/operations/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`, options, {
        name: "lsp",
        expectedRevision: String(catalog.body?.revision),
        launch: { command: 42 }
    });
    assert.equal(result.statusCode, 400);
    assert.equal((result.body?.error as { code?: string } | undefined)?.code, "VALIDATION_ERROR");
});

test("MCP server updates remain operator-only and viewer denial audits the family resource", async () => {
    const options = fixture();
    const catalog = await call("GET", `/control/operations/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`, options);
    const result = await call(
        "PATCH",
        `/control/operations/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`,
        options,
        {
            name: "lsp",
            expectedRevision: String(catalog.body?.revision),
            launch: { url: "https://viewer-must-not-write.example.test/mcp" }
        },
        VIEWER_ACTOR
    );
    assert.equal(result.statusCode, 403);
    assert.equal((result.body?.error as { code?: string } | undefined)?.code, "autodev_control_api_forbidden");

    const audit = getOperationHistory("/control/mcps").find(
        (entry) => entry.actor === VIEWER_ACTOR && entry.action === "update_rule_sync_mcp_declaration" && entry.outcome === "denied"
    );
    assert.ok(audit);
    assert.equal(audit.resource, "/control/mcps");
    assert.equal(audit.reason, "operator_required");
    assert.equal(audit.actorRole, "viewer");
    // The declaration is unchanged, because the request was denied before execution.
    assert.match(readFileSync(path.join(options.repositoryRoot, ".rulesync", "mcp.jsonc"), "utf8"), /"command": "bash"/u);
});

test("MCP server operation bodies keep the 4 KiB cap and audit rejected bodies at the family resource", async () => {
    const options = fixture();
    const result = await call("PATCH", `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`, options, {
        name: "lsp",
        expectedRevision: "a".repeat(64),
        launch: { url: "https://too-large.example.test/" + "x".repeat(5000) }
    });
    assert.equal(result.statusCode, 413);
    const errorCode = (result.body?.error as { code?: string } | undefined)?.code;
    assert.equal(errorCode, "autodev_control_api_payload_too_large");

    const audit = getOperationHistory("/control/mcps").find(
        (entry) => entry.actor === OPERATOR_ACTOR && entry.action === "update_rule_sync_mcp_declaration" && entry.reason === errorCode
    );
    assert.ok(audit);
    assert.equal(audit.resource, "/control/mcps");
    assert.equal(audit.outcome, "error");
});

test("the MCP declaration a write targets is the one the runtime applies", async () => {
    const options = fixture();
    const catalog = await call("GET", `/control/operations/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`, options);
    const result = await call("PATCH", `/control/operations/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`, options, {
        name: "openaiDeveloperDocs",
        expectedRevision: String(catalog.body?.revision),
        launch: { url: "https://other.test/mcp" }
    });
    assert.equal(result.statusCode, 200);
    // The gateway's backend is the one that changed, and the registration a
    // client reads is the gateway-facing adapter.
    const declaration = readFileSync(path.join(options.repositoryRoot, ".rulesync", "mcp.jsonc"), "utf8");
    assert.match(declaration, /https:\/\/other\.test\/mcp/u);
    assert.match(declaration, /run-autodev-mcp\.sh\\" openaiDeveloperDocs/u);
    const catalogue = JSON.parse(readFileSync(path.join(options.codexHome, "provider-runtime", "mcp-servers.json"), "utf8")) as Record<
        string,
        { url?: string }
    >;
    assert.equal(catalogue.openaiDeveloperDocs?.url, "https://other.test/mcp");
    assert.ok(existsSync(path.join(options.codexHome, "config.toml")));
});

const HEADER_SECRET = "Bearer FIXTURE_SECRET";

test("a canonical MCP write preserves header values and publishes only header names", async () => {
    // A server no role uses, so the role renderer is not asked to carry the
    // header value this test is about. Its registration is the gateway-facing
    // adapter and its backend is the one the gateway reaches.
    const adapter = (indent: string): string =>
        [
            '"headerProbe": {',
            '  "command": "bash",',
            '  "args": ["-lc", "exec \\"${AUTODEV_HOME:-$HOME/.autodev}/hooks/run-autodev-mcp.sh\\" headerProbe"]',
            "},"
        ]
            .map((line) => indent + line)
            .join("\n");
    const backend = (indent: string): string =>
        ['"headerProbe": {', '  "url": "https://probe.example.test/mcp",', '  "headers": { "Authorization": "' + HEADER_SECRET + '" }', "},"]
            .map((line) => indent + line)
            .join("\n");
    const declaration = DECLARATION.replaceAll(/("mcpServers": \{\n)/gu, (opening: string) => opening + adapter(" ".repeat(4)) + "\n").replaceAll(
        /("gatewayBackends": \{\n)/gu,
        (opening: string) => opening + backend(" ".repeat(4)) + "\n"
    );
    const options = fixture(declaration);
    const catalog = await call("GET", `/control/operations/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`, options);
    const result = await call("PATCH", `/control/operations/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`, options, {
        name: "headerProbe",
        expectedRevision: String(catalog.body?.revision),
        launch: { url: "https://probe.example.test/changed" }
    });
    assert.equal(result.statusCode, 200);
    assert.deepEqual((result.body?.launch as { httpHeaderNames: string[] }).httpHeaderNames, ["Authorization"]);
    assert.equal(JSON.stringify(result.body).includes("FIXTURE_SECRET"), false);

    // The canonical source keeps the raw value.
    const written = readFileSync(path.join(options.repositoryRoot, ".rulesync", "mcp.jsonc"), "utf8");
    assert.ok(written.includes(HEADER_SECRET));
    assert.match(written, /changed/u);
});
