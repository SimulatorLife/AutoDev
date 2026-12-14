import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME
} from "@simulatorlife/autodev-core";
import { WorkspacePlaytestApprovalRepository } from "@simulatorlife/autodev-data/workspaces";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { responseRecorder } from "./support/control-api-harness.ts";

const TOKEN = "w".repeat(64);
const WORKSPACE_ID = "fixture/game";

function operationPath(name: string): string {
    return `${CONTROL_API_OPERATIONS_PATH}/${name}`;
}

function request(method: string, url: string, actor: string, body?: Record<string, unknown>): IncomingMessage {
    const headers: Record<string, string> = {
        host: "127.0.0.1",
        authorization: `Bearer ${TOKEN}`,
        "x-autodev-actor": actor
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    return Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), { method, url, headers }) as IncomingMessage;
}

const limits = {
    cpuCores: 1,
    memoryBytes: 256 * 1024 * 1024,
    processCount: 16,
    wallTimeMs: 30_000,
    artifactBytes: 16 * 1024 * 1024,
    workerCount: 1,
    episodeCount: 1000,
    maxStepsPerEpisode: 500,
    critiqueCount: 40
};

function approvalBody(expectedRevision: number | null) {
    return {
        expectedRevision,
        checkoutRoot: "/Users/operator/fixture-game",
        adapterImageDigest: `ghcr.io/owner/adapter@sha256:${"c".repeat(64)}`,
        workingDirectory: ".",
        adapterCommand: ["/usr/bin/node", "adapter.mjs"],
        allowedScenarios: ["tutorial"],
        allowedPolicies: ["heuristic"],
        limits,
        retentionDays: 14,
        issueReporting: "review",
        humanStudyAllowed: false
    };
}

function environment(root: string, workspaceIds: readonly string[] = [WORKSPACE_ID]) {
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(
        path.join(root, "config", "workspaces.json"),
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

async function call(
    root: string,
    repository: WorkspacePlaytestApprovalRepository,
    method: string,
    route: string,
    actor: string,
    body?: Record<string, unknown>
) {
    assert.equal(repository.rootDirectory(), path.join(root, "workspaces", "playtesting-approvals"));
    const requestBody = body === undefined ? undefined : { workspaceId: WORKSPACE_ID, ...body };
    const response = responseRecorder();
    await didHandleControlApiRequest(request(method, route, actor, requestBody), response, new URL(route, "http://127.0.0.1").pathname, {
        repositoryRoot: root,
        codexHome: root
    });
    const envelope = JSON.parse(response.body || "{}") as Record<string, unknown>;
    return {
        status: response.statusCode,
        headers: response.headers,
        body: typeof envelope.data === "object" && envelope.data !== null ? (envelope.data as Record<string, unknown>) : envelope
    };
}

type CanonicalOperationCli = ReturnType<typeof createAutoDevelopmentCli>;

function operationCli(root: string, coordinatorSession: string): CanonicalOperationCli {
    return createAutoDevelopmentCli({
        environment: {
            ...process.env,
            CODEX_HOME: root,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: root,
            AUTODEV_INTERNAL_REPO_ROOT: root,
            AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession
        },
        operatorActor: "workspace-operator"
    });
}

async function runCliOperation(cli: CanonicalOperationCli, name: string, arguments_: readonly string[]): Promise<Record<string, unknown>> {
    const chunks: string[] = [];
    let exitCode = 0;
    await cli.serve([name, ...arguments_, "--json"], {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    assert.equal(exitCode, 0);
    const envelope = JSON.parse(chunks.join("")) as {
        readonly ok?: boolean;
        readonly data?: Record<string, unknown>;
    } & Record<string, unknown>;
    const data = envelope.ok === true ? envelope.data : envelope;
    assert.ok(data);
    return data;
}

async function runCliOperationWithConfig(cli: CanonicalOperationCli, name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-playtest-operation-config-"));
    const configPath = path.join(directory, "config.json");
    writeFileSync(configPath, JSON.stringify({ commands: { [name]: { options: input } } }), "utf8");
    try {
        return await runCliOperation(cli, name, ["--config", configPath]);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

async function runCliOperationFailure(cli: CanonicalOperationCli, name: string, arguments_: readonly string[]): Promise<string> {
    const chunks: string[] = [];
    let exitCode = 0;
    await cli.serve([name, ...arguments_, "--json"], {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    assert.notEqual(exitCode, 0);
    return chunks.join("");
}

async function callMcpOperationFailure(cli: CanonicalOperationCli, name: string, input: Record<string, unknown>): Promise<string> {
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: input }
            })
        })
    );
    assert.equal(response.status, 200);
    const envelope = (await response.json()) as {
        readonly result?: {
            readonly isError?: boolean;
            readonly content?: readonly { readonly type?: string; readonly text?: string }[];
        };
    };
    assert.equal(envelope.result?.isError, true);
    const text = envelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(text);
    return text;
}

function diagnosticCode(value: unknown): string | undefined {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return /autodev_[a-z0-9_]+/u.exec(text)?.[0];
}

async function callMcpOperation(cli: CanonicalOperationCli, name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: input }
            })
        })
    );
    assert.equal(response.status, 200);
    const envelope = (await response.json()) as {
        readonly result?: {
            readonly isError?: boolean;
            readonly content?: readonly { readonly type?: string; readonly text?: string }[];
        };
    };
    assert.notEqual(envelope.result?.isError, true);
    const text = envelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(text);
    return JSON.parse(text) as Record<string, unknown>;
}

test("workspace Playtesting approval operation is operator-only, exact, revisioned, and revocable", async () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "autodev-workspace-approval-api-"));
    const root = realpathSync(rawRoot);
    const restore = environment(root);
    const repository = new WorkspacePlaytestApprovalRepository();
    const approveRoute = operationPath(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME);
    const readRoute = operationPath(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME) + `?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`;
    const revokeRoute = operationPath(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME);
    try {
        const viewerWrite = await call(root, repository, "POST", approveRoute, "workspace-viewer", approvalBody(null));
        assert.equal(viewerWrite.status, 403);

        // An approval authorizes the checkout; a pinned commit is not accepted.
        const pinned = await call(root, repository, "POST", approveRoute, "workspace-operator", { ...approvalBody(null), buildSha: "a".repeat(40) });
        assert.equal(pinned.status, 400);

        const approved = await call(root, repository, "POST", approveRoute, "workspace-operator", approvalBody(null));
        assert.equal(approved.status, 200);
        assert.equal(approved.body.workspaceId, WORKSPACE_ID);
        const saved = approved.body.approval as Record<string, unknown>;
        assert.equal(saved.revision, 1);
        assert.equal(saved.approvedBy, "workspace-operator");
        assert.equal(saved.revokedAt, null);

        const viewerRead = await call(root, repository, "GET", readRoute, "workspace-viewer");
        assert.equal(viewerRead.status, 200);
        assert.deepEqual(viewerRead.body.approval, saved);

        const activeOverwrite = await call(root, repository, "POST", approveRoute, "workspace-operator", approvalBody(1));
        assert.equal(activeOverwrite.status, 409);

        const revoked = await call(root, repository, "POST", revokeRoute, "workspace-operator", {
            expectedRevision: 1,
            approvalId: saved.approvalId,
            reason: "Adapter image review required"
        });
        assert.equal(revoked.status, 200);
        const revokedRecord = revoked.body.approval as Record<string, unknown>;
        assert.equal(revokedRecord.revision, 2);
        assert.equal(revokedRecord.revokedBy, "workspace-operator");
        assert.equal(revokedRecord.revocationReason, "Adapter image review required");

        const reapproved = await call(root, repository, "POST", approveRoute, "workspace-operator", approvalBody(2));
        assert.equal(reapproved.status, 200);
        assert.equal((reapproved.body.approval as Record<string, unknown>).revision, 3);
    } finally {
        restore();
        rmSync(rawRoot, { recursive: true, force: true });
    }
});

test("workspace Playtesting approval read returns the same result through CLI, MCP, and authenticated HTTP", async () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "autodev-workspace-approval-parity-"));
    const root = realpathSync(rawRoot);
    const restore = environment(root);
    const repository = new WorkspacePlaytestApprovalRepository();
    const approveRoute = operationPath(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME);
    const readRoute = operationPath(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME) + `?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`;
    const cli = operationCli(root, "workspace-approval-operation-parity");
    try {
        const approved = await call(root, repository, "POST", approveRoute, "workspace-operator", approvalBody(null));
        assert.equal(approved.status, 200);

        const http = await call(root, repository, "GET", readRoute, "workspace-viewer");
        assert.equal(http.status, 200);
        const cliData = await runCliOperation(cli, CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME, ["--workspace-id", WORKSPACE_ID]);
        const mcpData = await callMcpOperation(cli, CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME, { workspaceId: WORKSPACE_ID });

        assert.deepEqual(cliData, http.body);
        assert.deepEqual(mcpData, http.body);
        assert.deepEqual(http.body.approval, approved.body.approval);

        const missingWorkspaceId = "other/game";
        const missingWorkspaceRoute =
            operationPath(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME) + `?workspaceId=${encodeURIComponent(missingWorkspaceId)}`;
        const cliError = await runCliOperationFailure(cli, CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME, [
            "--workspace-id",
            missingWorkspaceId
        ]);
        const mcpError = await callMcpOperationFailure(cli, CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME, {
            workspaceId: missingWorkspaceId
        });
        const httpError = await call(root, repository, "GET", missingWorkspaceRoute, "workspace-viewer");

        assert.equal(httpError.status, 404);
        const canonicalErrorMessage = "The requested workspace was not found.";
        assert.equal(diagnosticCode(cliError), "autodev_workspace_not_found");
        assert.ok(cliError.includes(canonicalErrorMessage));
        assert.ok(mcpError.includes(canonicalErrorMessage));
        assert.equal(diagnosticCode(httpError.body), "autodev_workspace_not_found");
        assert.ok(JSON.stringify(httpError.body).includes(canonicalErrorMessage));
    } finally {
        restore();
        rmSync(rawRoot, { recursive: true, force: true });
    }
});

test("workspace Playtesting approval mutations return the same result through CLI, MCP, and authenticated HTTP", async () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "autodev-workspace-approval-mutation-parity-"));
    const root = realpathSync(rawRoot);
    const workspaceIds = [WORKSPACE_ID, "fixture/mcp", "fixture/http"];
    const restore = environment(root, workspaceIds);
    const repository = new WorkspacePlaytestApprovalRepository();
    const approveRoute = operationPath(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME);
    const revokeRoute = operationPath(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME);
    const cli = operationCli(root, "workspace-approval-mutation-parity");
    const executionCases = [
        { surface: "cli" as const, workspaceId: WORKSPACE_ID },
        { surface: "mcp" as const, workspaceId: "fixture/mcp" },
        { surface: "http" as const, workspaceId: "fixture/http" }
    ];
    const execute = async (
        surface: (typeof executionCases)[number]["surface"],
        method: string,
        name: string,
        route: string,
        input: Record<string, unknown>
    ) => {
        if (surface === "cli") return runCliOperationWithConfig(cli, name, input);
        if (surface === "mcp") return callMcpOperation(cli, name, input);
        const response = await call(root, repository, method, route, "workspace-operator", input);
        assert.equal(response.status, 200);
        return response.body;
    };
    const normalize = (value: Record<string, unknown>) => {
        const normalizeFields = (fields: Record<string, unknown>) =>
            Object.fromEntries(
                Object.entries(fields).map(([key, fieldValue]) => [
                    key,
                    key === "workspaceId"
                        ? "<workspace>"
                        : key === "approvalId"
                          ? "<approval-id>"
                          : key === "approvedAt" || key === "revokedAt"
                            ? fieldValue === null
                                ? null
                                : "<timestamp>"
                            : fieldValue
                ])
            );
        return {
            ...normalizeFields(value),
            approval: normalizeFields(value.approval as Record<string, unknown>)
        };
    };

    try {
        const approvedResults: Record<string, unknown>[] = [];
        for (const { surface, workspaceId } of executionCases) {
            const approved = await execute(surface, "POST", CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME, approveRoute, {
                workspaceId,
                ...approvalBody(null)
            });
            const saved = repository.read(workspaceId);
            assert.ok(saved);
            assert.equal(saved.revision, 1);
            assert.equal(saved.approvedBy, "workspace-operator");
            assert.deepEqual(approved.approval, saved);
            approvedResults.push(normalize(approved));
        }
        assert.deepEqual(approvedResults[1], approvedResults[0]);
        assert.deepEqual(approvedResults[2], approvedResults[0]);

        const revokedResults: Record<string, unknown>[] = [];
        for (const { surface, workspaceId } of executionCases) {
            const saved = repository.read(workspaceId);
            assert.ok(saved);
            const revoked = await execute(surface, "POST", CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME, revokeRoute, {
                workspaceId,
                expectedRevision: saved.revision,
                approvalId: saved.approvalId,
                reason: "Adapter image review required"
            });
            const revokedApproval = revoked.approval as Record<string, unknown>;
            assert.equal(revokedApproval.revision, 2);
            assert.equal(revokedApproval.revokedBy, "workspace-operator");
            assert.equal(revokedApproval.revocationReason, "Adapter image review required");
            assert.deepEqual(revokedApproval, repository.read(workspaceId));
            revokedResults.push(normalize(revoked));
        }
        assert.deepEqual(revokedResults[1], revokedResults[0]);
        assert.deepEqual(revokedResults[2], revokedResults[0]);
    } finally {
        restore();
        rmSync(rawRoot, { recursive: true, force: true });
    }
});

test("workspace Playtesting operation rejects unknown workspaces and caller-added approval fields", async () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "autodev-workspace-approval-invalid-"));
    const root = realpathSync(rawRoot);
    const restore = environment(root);
    const repository = new WorkspacePlaytestApprovalRepository();
    const approveRoute = operationPath(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME);
    try {
        const unknown = await call(root, repository, "POST", approveRoute, "workspace-operator", {
            ...approvalBody(null),
            workspaceId: "other/game"
        });
        assert.equal(unknown.status, 404);

        const extra = await call(root, repository, "POST", approveRoute, "workspace-operator", { ...approvalBody(null), unexpected: true });
        assert.equal(extra.status, 400);
        assert.equal(repository.read(WORKSPACE_ID), null);
    } finally {
        restore();
        rmSync(rawRoot, { recursive: true, force: true });
    }
});
