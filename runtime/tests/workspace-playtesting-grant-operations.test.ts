import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_APPROVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_REVOKE_OPERATION_NAME,
    type WorkspacePlaytestingGrant
} from "@simulatorlife/autodev-core";
import { ConfigRepository } from "@simulatorlife/autodev-data";
import { WorkspacePlaytestingGrantRepository } from "@simulatorlife/autodev-data/workspaces";

import { PLAYTEST_PROCESS_SESSION_HEADER } from "../src/control-api/playtesting-session-context.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { responseRecorder } from "./support/control-api-harness.ts";
import {
    callMcpOperation,
    callMcpOperationFailure,
    diagnosticCode,
    operationCli,
    runCliOperation,
    runCliOperationFailure,
    runCliOperationWithConfig
} from "./support/operation-harness.ts";
import { playtestingLimits } from "./support/playtesting-grant.ts";
import { hostReadyRunControl } from "./support/playtesting-run-control.ts";

const TOKEN = "v".repeat(64);
const WORKSPACE_ID = "fixture/game";

function operationPath(name: string): string {
    return `${CONTROL_API_OPERATIONS_PATH}/${name}`;
}

const LIST_PATH = operationPath(CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME);
const APPROVE_PATH = operationPath(CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_APPROVE_OPERATION_NAME);
const REVOKE_PATH = operationPath(CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_REVOKE_OPERATION_NAME);

interface ControlCall {
    readonly method: string;
    readonly route: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: Record<string, unknown> | undefined;
}

function personHeaders(actor: string): Readonly<Record<string, string>> {
    return { authorization: `Bearer ${TOKEN}`, "x-autodev-actor": actor };
}

function request({ method, route, headers, body }: ControlCall): IncomingMessage {
    return Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
        method,
        url: route,
        headers: { host: "127.0.0.1", ...headers, ...(body !== undefined && { "content-type": "application/json" }) }
    }) as IncomingMessage;
}

function approvalBody(expectedRevision: number | null) {
    return {
        expectedRevision,
        limits: playtestingLimits(),
        inputKinds: ["keyboard", "pointer"],
        allowRegistryInstall: false,
        allowRunningUrl: true,
        evidenceRetentionDays: 14,
        issueReporting: "off"
    };
}

function environment(root: string, workspaceIds: readonly string[] = [WORKSPACE_ID]) {
    mkdirSync(path.join(root, "config"), { recursive: true });
    const catalogPath = path.join(root, "config", "workspaces.json");
    writeFileSync(
        catalogPath,
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: workspaceIds.map((id) => ({
                id,
                baseBranch: "main",
                enabled: true,
                agentRoles: null
            }))
        }),
        "utf8"
    );
    const previous = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS,
        codexHome: process.env.CODEX_HOME
    };
    process.env.AUTODEV_CONTROL_API_TOKEN = TOKEN;
    process.env.CODEX_HOME = root;
    process.env.AUTODEV_CONTROL_VIEWERS = "workspace-viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "workspace-operator";
    return {
        catalogPath,
        restore: () => {
            if (previous.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
            else process.env.AUTODEV_CONTROL_API_TOKEN = previous.token;
            if (previous.viewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
            else process.env.AUTODEV_CONTROL_VIEWERS = previous.viewers;
            if (previous.operators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
            else process.env.AUTODEV_CONTROL_OPERATORS = previous.operators;
            if (previous.codexHome === undefined) delete process.env.CODEX_HOME;
            else process.env.CODEX_HOME = previous.codexHome;
        }
    };
}

async function send(root: string, control: ControlCall) {
    const response = responseRecorder();
    await didHandleControlApiRequest(request(control), response, new URL(control.route, "http://127.0.0.1").pathname, {
        repositoryRoot: root,
        codexHome: root,
        playtestingRunControl: hostReadyRunControl({
            artifactStoreForWorkspace: () => assert.fail("reading capabilities stores nothing"),
            readWorkspaceCatalog: () => new ConfigRepository(root).readWorkspaceCatalog()
        })
    });
    const envelope = JSON.parse(response.body || "{}") as Record<string, unknown>;
    return {
        status: response.statusCode,
        headers: response.headers,
        body: typeof envelope.data === "object" && envelope.data !== null ? (envelope.data as Record<string, unknown>) : envelope
    };
}

async function call(root: string, method: string, route: string, actor: string, body?: Record<string, unknown>) {
    const payload = body === undefined ? undefined : { workspaceId: WORKSPACE_ID, ...body };
    return send(root, { method, route, headers: personHeaders(actor), body: payload });
}

function grantIn(body: Record<string, unknown>): WorkspacePlaytestingGrant {
    assert.ok(body.grant);
    return body.grant as WorkspacePlaytestingGrant;
}

function fixture(t: { after(callback: () => void): void }, workspaceIds?: readonly string[]) {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "playtesting-grant-operations-"));
    const root = realpathSync(rawRoot);
    const applied = environment(root, workspaceIds);
    t.after(() => {
        applied.restore();
        rmSync(rawRoot, { recursive: true, force: true });
    });
    return { root, catalogPath: applied.catalogPath, repository: new WorkspacePlaytestingGrantRepository() };
}

test("a workspace has one Playtesting grant that only an operator approves and revokes", async (t) => {
    const { root, repository } = fixture(t);
    const list = `${LIST_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`;

    assert.equal((await call(root, "POST", APPROVE_PATH, "workspace-viewer", approvalBody(null))).status, 403);
    assert.equal(repository.read(WORKSPACE_ID), null);
    const none = await call(root, "GET", list, "workspace-viewer");
    assert.equal(none.status, 200);
    assert.equal(none.body.grant, null);

    const approved = await call(root, "POST", APPROVE_PATH, "workspace-operator", approvalBody(null));
    assert.equal(approved.status, 200);
    const grant = grantIn(approved.body);
    assert.equal(grant.revision, 1);
    assert.equal(grant.approvedBy, "workspace-operator", "the approver is the authenticated actor");
    assert.deepEqual(repository.read(WORKSPACE_ID), grant);
    assert.deepEqual((await call(root, "GET", list, "workspace-viewer")).body.grant, grant);

    // A grant in force is revoked before another one takes its place.
    const overwrite = await call(root, "POST", APPROVE_PATH, "workspace-operator", approvalBody(1));
    assert.equal(overwrite.status, 409);
    assert.equal(diagnosticCode(overwrite.body), "autodev_workspace_playtesting_grant_revision_conflict");

    const revocation = { expectedRevision: 1, grantId: grant.grantId, reason: "The game changed owner" };
    assert.equal((await call(root, "POST", REVOKE_PATH, "workspace-viewer", revocation)).status, 403);
    assert.equal((await call(root, "POST", REVOKE_PATH, "workspace-operator", { ...revocation, expectedRevision: 2 })).status, 409);
    assert.equal(repository.read(WORKSPACE_ID)?.revokedAt, null);
    const revoked = await call(root, "POST", REVOKE_PATH, "workspace-operator", revocation);
    assert.equal(revoked.status, 200);
    assert.equal(grantIn(revoked.body).revision, 2);
    assert.equal(grantIn(revoked.body).revokedBy, "workspace-operator");

    const next = await call(root, "POST", APPROVE_PATH, "workspace-operator", approvalBody(2));
    assert.equal(next.status, 200);
    assert.equal(grantIn(next.body).revision, 3);
    assert.notEqual(grantIn(next.body).grantId, grant.grantId);
});

test("a grant request is refused when it names its own author, an unknown field or a limit out of range", async (t) => {
    const { root, repository } = fixture(t);
    for (const body of [
        { ...approvalBody(null), approvedBy: "someone-else" },
        { ...approvalBody(null), shellCommand: ["node", "server.mjs"] },
        { ...approvalBody(null), limits: playtestingLimits({ episodeCount: 1_000_000 }) },
        { ...approvalBody(null), inputKinds: [] }
    ]) {
        assert.equal((await call(root, "POST", APPROVE_PATH, "workspace-operator", body)).status, 400);
    }
    const unknownQuery = `${LIST_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}&unexpected=value`;
    assert.equal((await call(root, "GET", unknownQuery, "workspace-viewer")).status, 400);
    assert.equal(repository.read(WORKSPACE_ID), null);
});

test("a grant is never approved for an unknown or disabled workspace, and stays revocable once disabled", async (t) => {
    const { root, catalogPath, repository } = fixture(t);
    const unknown = await call(root, "POST", APPROVE_PATH, "workspace-operator", { ...approvalBody(null), workspaceId: "other/game" });
    assert.equal(unknown.status, 404);
    assert.equal(diagnosticCode(unknown.body), "autodev_workspace_not_found");

    const grant = grantIn((await call(root, "POST", APPROVE_PATH, "workspace-operator", approvalBody(null))).body);
    writeFileSync(
        catalogPath,
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: [{ id: WORKSPACE_ID, baseBranch: "main", enabled: false, agentRoles: null }]
        }),
        "utf8"
    );
    const disabled = await call(root, "POST", APPROVE_PATH, "workspace-operator", approvalBody(1));
    assert.equal(disabled.status, 409);
    assert.equal(diagnosticCode(disabled.body), "autodev_workspace_playtesting_grant_disabled");
    const revoked = await call(root, "POST", REVOKE_PATH, "workspace-operator", {
        expectedRevision: 1,
        grantId: grant.grantId,
        reason: "The workspace is disabled"
    });
    assert.equal(revoked.status, 200);
    assert.notEqual(repository.read(WORKSPACE_ID)?.revokedAt, null);
});

test("no MCP caller can approve or revoke a grant, though it can read one", async (t) => {
    const { root, repository } = fixture(t);
    const cli = operationCli(root, "workspace-playtesting-grant-mcp");
    const mcp = async (method: string, parameters: Record<string, unknown>) => {
        const response = await cli.fetch(
            new Request("http://autodev.test/mcp", {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: parameters })
            })
        );
        return (await response.json()) as {
            readonly error?: unknown;
            readonly result?: { readonly isError?: boolean; readonly tools?: readonly { readonly name: string }[] };
        };
    };
    const names = (await mcp("tools/list", {})).result?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(names.includes(CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME));
    assert.ok(!names.includes(CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_APPROVE_OPERATION_NAME));
    assert.ok(!names.includes(CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_REVOKE_OPERATION_NAME));

    const approval = await mcp("tools/call", {
        name: CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_APPROVE_OPERATION_NAME,
        arguments: { workspaceId: WORKSPACE_ID, ...approvalBody(null) }
    });
    assert.ok(approval.error !== undefined || approval.result?.isError === true);
    assert.equal(repository.read(WORKSPACE_ID), null);
});

test("the operator CLI and authenticated HTTP store the same grant, and every surface reads it alike", async (t) => {
    const { root, repository } = fixture(t, [WORKSPACE_ID, "fixture/cli"]);
    const cli = operationCli(root, "workspace-playtesting-grant-parity");
    const terms = (body: Record<string, unknown>) => {
        const { workspaceId: _workspaceId, grantId: _grantId, approvedAt: _approvedAt, revokedAt, ...rest } = grantIn(body);
        return { ...rest, isRevoked: revokedAt !== null };
    };
    const cliApproved = await runCliOperationWithConfig(cli, CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_APPROVE_OPERATION_NAME, {
        workspaceId: "fixture/cli",
        ...approvalBody(null)
    });
    const httpApproved = await call(root, "POST", APPROVE_PATH, "workspace-operator", approvalBody(null));
    assert.deepEqual(terms(cliApproved), terms(httpApproved.body));

    const http = await call(root, "GET", `${LIST_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`, "workspace-viewer");
    assert.deepEqual(
        await runCliOperation(cli, CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME, ["--workspace-id", WORKSPACE_ID]),
        http.body
    );
    assert.deepEqual(
        await callMcpOperation(cli, CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME, { workspaceId: WORKSPACE_ID }),
        http.body
    );

    const cliGrant = repository.read("fixture/cli");
    assert.ok(cliGrant);
    const cliRevoked = await runCliOperationWithConfig(cli, CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_REVOKE_OPERATION_NAME, {
        workspaceId: "fixture/cli",
        expectedRevision: 1,
        grantId: cliGrant.grantId,
        reason: "No longer needed"
    });
    const httpRevoked = await call(root, "POST", REVOKE_PATH, "workspace-operator", {
        expectedRevision: 1,
        grantId: grantIn(httpApproved.body).grantId,
        reason: "No longer needed"
    });
    assert.deepEqual(terms(cliRevoked), terms(httpRevoked.body));
});

test("reading the grant of an unknown workspace is refused alike by CLI, MCP and authenticated HTTP", async (t) => {
    const { root } = fixture(t);
    const cli = operationCli(root, "workspace-playtesting-grant-refusal");
    const workspaceId = "other/game";
    const http = await call(root, "GET", `${LIST_PATH}?workspaceId=${encodeURIComponent(workspaceId)}`, "workspace-viewer");
    assert.equal(http.status, 404);
    const cliText = await runCliOperationFailure(cli, CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME, ["--workspace-id", workspaceId]);
    const mcpText = await callMcpOperationFailure(cli, CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_LIST_OPERATION_NAME, { workspaceId });
    for (const refusal of [JSON.stringify(http.body), cliText, mcpText]) assert.ok(refusal.includes("The requested workspace was not found."));
    assert.equal(diagnosticCode(http.body), "autodev_workspace_not_found");
    assert.equal(diagnosticCode(cliText), "autodev_workspace_not_found");
});

test("the scoped Playtesting credential never inherits the authority of an operator with the same name", async (t) => {
    const { root } = fixture(t);
    const serviceToken = "s".repeat(64);
    const service = {
        AUTODEV_PLAYTEST_CONTROL_API_TOKEN: serviceToken,
        AUTODEV_PLAYTEST_CONTROL_API_ACTOR: "workspace-operator",
        AUTODEV_PLAYTEST_CONTROL_API_ROLE: "playtester"
    };
    const previous = Object.keys(service).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, service);
    t.after(() => {
        for (const [name, value] of previous) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    const capabilities = operationPath("playtesting/capabilities");

    const urlSource = (body: Record<string, unknown>) => (body.launchSources as Record<string, { readonly status: string }>).url?.status;
    assert.equal((await call(root, "POST", APPROVE_PATH, "workspace-operator", approvalBody(null))).status, 200);

    // The person's request is served first, so whatever it leaves behind is there to be reused.
    const own = await call(root, "POST", capabilities, "workspace-operator", {});
    assert.equal(own.status, 200);
    assert.equal(urlSource(own.body), "ready", "the operator may launch a URL");

    const relay = async (headers: Readonly<Record<string, string>>) =>
        send(root, {
            method: "POST",
            route: capabilities,
            headers: { ...headers, authorization: `Bearer ${serviceToken}` },
            body: { workspaceId: WORKSPACE_ID }
        });
    const unbound = await relay({});
    assert.equal(unbound.status, 401);
    assert.equal(diagnosticCode(unbound.body), "autodev_control_playtesting_session_required");

    const session = { workspaceId: WORKSPACE_ID, role: "playtester", actor: "workspace-operator" };
    const relayed = await relay({
        [PLAYTEST_PROCESS_SESSION_HEADER]: Buffer.from(JSON.stringify(session), "utf8").toString("base64url")
    });
    assert.equal(relayed.status, 200);
    assert.equal(urlSource(relayed.body), "unavailable", "an agent session may not");

    assert.equal(urlSource((await call(root, "POST", capabilities, "workspace-operator", {})).body), "ready");
});
