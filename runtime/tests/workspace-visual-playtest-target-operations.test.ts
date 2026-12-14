import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME
} from "@simulatorlife/autodev-core";
import { WorkspaceVisualPlaytestTargetRepository } from "@simulatorlife/autodev-data/workspaces";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { responseRecorder } from "./support/control-api-harness.ts";

const TOKEN = "v".repeat(64);
const WORKSPACE_ID = "fixture/game";

function operationPath(name: string): string {
    return `${CONTROL_API_OPERATIONS_PATH}/${name}`;
}

const LIST_TARGETS_PATH = operationPath(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME);
const APPROVE_TARGET_PATH = operationPath(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME);
const REVOKE_TARGET_PATH = operationPath(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME);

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
    episodeCount: 1,
    maxStepsPerEpisode: 80,
    wallTimeMs: 120_000,
    smartRequestsPerEpisode: 30,
    smartTokensPerEpisode: 25_000,
    screenshotCountPerEpisode: 160,
    artifactBytesPerEpisode: 64 * 1024 * 1024
};

function approvalBody(expectedRevision: number | null) {
    return {
        expectedRevision,
        targetId: "racing-game-local",
        name: "RacingGame local browser",
        entryUrl: "http://localhost:5173/",
        allowedOrigins: ["http://localhost:5173"],
        inputCapabilities: ["keyboard", "pointer"],
        controlTimingClass: "turn-based",
        entryRequirements: "none",
        limits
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

async function call(
    root: string,
    _repository: WorkspaceVisualPlaytestTargetRepository,
    method: string,
    route: string,
    actor: string,
    body?: Record<string, unknown>
) {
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
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-visual-target-operation-config-"));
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

test("visual target operations are operator-only, separate, revisioned, and revocable", async () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "visual-target-control-api-"));
    const root = realpathSync(rawRoot);
    const environment_ = environment(root);
    const repository = new WorkspaceVisualPlaytestTargetRepository();
    try {
        const viewerWrite = await call(root, repository, "POST", APPROVE_TARGET_PATH, "workspace-viewer", approvalBody(null));
        assert.equal(viewerWrite.status, 403);

        const extra = await call(root, repository, "POST", APPROVE_TARGET_PATH, "workspace-operator", {
            ...approvalBody(null),
            shellCommand: ["node", "server.mjs"]
        });
        assert.equal(extra.status, 400);
        assert.deepEqual(repository.list(WORKSPACE_ID), []);

        const approved = await call(root, repository, "POST", APPROVE_TARGET_PATH, "workspace-operator", approvalBody(null));
        assert.equal(approved.status, 200);
        assert.equal(approved.body.workspaceId, WORKSPACE_ID);
        const targets = approved.body.targets as Record<string, unknown>[];
        assert.equal(targets.length, 1);
        const saved = targets[0]!;
        assert.equal(saved.targetId, "racing-game-local");
        assert.equal(saved.revision, 1);
        assert.equal(saved.approvedBy, "workspace-operator");
        assert.equal(saved.sandboxProfile, "transient-browser-profile");

        const viewerRead = await call(
            root,
            repository,
            "GET",
            `${LIST_TARGETS_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`,
            "workspace-viewer"
        );
        assert.equal(viewerRead.status, 200);
        assert.deepEqual(viewerRead.body.targets, targets);

        const activeOverwrite = await call(root, repository, "POST", APPROVE_TARGET_PATH, "workspace-operator", approvalBody(1));
        assert.equal(activeOverwrite.status, 409);

        const revoked = await call(root, repository, "POST", REVOKE_TARGET_PATH, "workspace-operator", {
            targetId: "racing-game-local",
            expectedRevision: 1,
            approvalId: saved.approvalId,
            reason: "The target URL is no longer controlled"
        });
        assert.equal(revoked.status, 200);
        const revokedTarget = (revoked.body.targets as Record<string, unknown>[])[0]!;
        assert.equal(revokedTarget.revision, 2);
        assert.equal(revokedTarget.revokedBy, "workspace-operator");

        const reapproved = await call(root, repository, "POST", APPROVE_TARGET_PATH, "workspace-operator", approvalBody(2));
        assert.equal(reapproved.status, 200);
        assert.equal((reapproved.body.targets as Record<string, unknown>[])[0]?.revision, 3);
    } finally {
        environment_.restore();
        rmSync(rawRoot, { recursive: true, force: true });
    }
});

test("visual target operations bind workspace scope and refuse unsafe URLs and unknown fields", async () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "visual-target-invalid-api-"));
    const root = realpathSync(rawRoot);
    const environment_ = environment(root);
    const repository = new WorkspaceVisualPlaytestTargetRepository();
    try {
        const unknownWorkspace = await call(root, repository, "POST", APPROVE_TARGET_PATH, "workspace-operator", {
            ...approvalBody(null),
            workspaceId: "other/game"
        });
        assert.equal(unknownWorkspace.status, 404);

        const query = await call(
            root,
            repository,
            "GET",
            `${LIST_TARGETS_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}&unexpected=value`,
            "workspace-viewer"
        );
        assert.equal(query.status, 400);

        const unsafeUrl = await call(root, repository, "POST", APPROVE_TARGET_PATH, "workspace-operator", {
            ...approvalBody(null),
            entryUrl: "http://games.example.test/"
        });
        assert.equal(unsafeUrl.status, 400);
        assert.deepEqual(repository.list(WORKSPACE_ID), []);

        writeFileSync(
            environment_.catalogPath,
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [
                    {
                        id: WORKSPACE_ID,
                        baseBranch: "main",
                        enabled: false,
                        agentRoles: null
                    }
                ]
            }),
            "utf8"
        );
        const disabled = await call(root, repository, "POST", APPROVE_TARGET_PATH, "workspace-operator", approvalBody(null));
        assert.equal(disabled.status, 409);
    } finally {
        environment_.restore();
        rmSync(rawRoot, { recursive: true, force: true });
    }
});

test("visual target approvals and revocations return the same results through CLI, MCP, and authenticated HTTP", async () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "visual-target-mutation-parity-"));
    const root = realpathSync(rawRoot);
    const workspaceIds = [WORKSPACE_ID, "fixture/mcp", "fixture/http"];
    const environment_ = environment(root, workspaceIds);
    const repository = new WorkspaceVisualPlaytestTargetRepository();
    const cli = operationCli(root, "workspace-visual-target-mutation-parity");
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
            targets: (value.targets as Record<string, unknown>[]).map(normalizeFields)
        };
    };

    try {
        const approvedResults: Record<string, unknown>[] = [];
        for (const { surface, workspaceId } of executionCases) {
            const approved = await execute(
                surface,
                "POST",
                CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME,
                APPROVE_TARGET_PATH,
                { workspaceId, ...approvalBody(null) }
            );
            const saved = repository.list(workspaceId)[0];
            assert.ok(saved);
            assert.equal(saved.revision, 1);
            assert.equal(saved.approvedBy, "workspace-operator");
            assert.deepEqual(approved.targets, repository.list(workspaceId));
            approvedResults.push(normalize(approved));
        }
        assert.deepEqual(approvedResults[1], approvedResults[0]);
        assert.deepEqual(approvedResults[2], approvedResults[0]);

        const revokedResults: Record<string, unknown>[] = [];
        for (const { surface, workspaceId } of executionCases) {
            const saved = repository.list(workspaceId)[0];
            assert.ok(saved);
            const revoked = await execute(surface, "POST", CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME, REVOKE_TARGET_PATH, {
                workspaceId,
                targetId: saved.targetId,
                expectedRevision: saved.revision,
                approvalId: saved.approvalId,
                reason: "The target URL is no longer controlled"
            });
            const revokedTarget = (revoked.targets as Record<string, unknown>[])[0];
            assert.ok(revokedTarget);
            assert.equal(revokedTarget.revision, 2);
            assert.equal(revokedTarget.revokedBy, "workspace-operator");
            assert.deepEqual(revoked.targets, repository.list(workspaceId));
            revokedResults.push(normalize(revoked));
        }
        assert.deepEqual(revokedResults[1], revokedResults[0]);
        assert.deepEqual(revokedResults[2], revokedResults[0]);
    } finally {
        environment_.restore();
        rmSync(rawRoot, { recursive: true, force: true });
    }
});

test("visual target listing returns the same result through CLI, MCP, and authenticated HTTP", async () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "visual-target-operation-parity-"));
    const root = realpathSync(rawRoot);
    const environment_ = environment(root);
    const repository = new WorkspaceVisualPlaytestTargetRepository();
    const cli = operationCli(root, "workspace-visual-target-operation-parity");
    try {
        const approved = await call(root, repository, "POST", APPROVE_TARGET_PATH, "workspace-operator", approvalBody(null));
        assert.equal(approved.status, 200);

        const http = await call(root, repository, "GET", `${LIST_TARGETS_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`, "workspace-viewer");
        assert.equal(http.status, 200);
        const cliData = await runCliOperation(cli, CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME, [
            "--workspace-id",
            WORKSPACE_ID
        ]);
        const mcpData = await callMcpOperation(cli, CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME, {
            workspaceId: WORKSPACE_ID
        });

        assert.deepEqual(cliData, http.body);
        assert.deepEqual(mcpData, http.body);
        assert.deepEqual(http.body.targets, approved.body.targets);

        const missingWorkspaceId = "other/game";
        const missingWorkspaceRoute = `${LIST_TARGETS_PATH}?workspaceId=${encodeURIComponent(missingWorkspaceId)}`;
        const cliError = await runCliOperationFailure(cli, CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME, [
            "--workspace-id",
            missingWorkspaceId
        ]);
        const mcpError = await callMcpOperationFailure(cli, CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME, {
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
        environment_.restore();
        rmSync(rawRoot, { recursive: true, force: true });
    }
});
