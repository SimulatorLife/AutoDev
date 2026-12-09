import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID,
    CONTROL_API_GITHUB_SCHEMA_ID,
    CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID,
    controlApiGithubManagedJobPatchResponseSchema,
    controlApiGithubResponseSchema,
    controlApiGithubWorkflowEnablementPatchResponseSchema
} from "@simulatorlife/autodev-core";
import { GithubActionsAdapter } from "@simulatorlife/autodev-data";

import { didHandleControlApiRequest, setGithubActionsAdapterForTests } from "../src/control-api/request-handler.ts";

const SERVICE_TOKEN = "test-control-service-token";

interface FakeResponse {
    statusCode: number;
    headers: Record<string, string>;
    bodyText: string;
}

async function invokeControlApi(
    method: string,
    pathname: string,
    options: {
        readonly role?: "operator" | "viewer";
        readonly body?: unknown;
        readonly repositoryRoot: string;
    }
): Promise<{ readonly statusCode: number; readonly headers: Record<string, string>; readonly body: Record<string, unknown> }> {
    const rawBody = options.body === undefined ? "" : JSON.stringify(options.body);
    const stream = Readable.from(rawBody ? [Buffer.from(rawBody, "utf8")] : []);
    const request = Object.assign(stream, {
        method,
        url: pathname,
        headers: {
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": options.role === "viewer" ? "viewer-a" : "operator-a",
            "x-autodev-actor-role": options.role ?? "operator",
            ...(rawBody && { "content-type": "application/json", "content-length": String(Buffer.byteLength(rawBody)) })
        },
        socket: { remoteAddress: "127.0.0.1" }
    }) as unknown as IncomingMessage;

    const captured: FakeResponse = { statusCode: 200, headers: {}, bodyText: "" };
    const response = {
        statusCode: 200,
        headersSent: false,
        setHeader(name: string, value: string | string[]) {
            captured.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
        },
        getHeader(name: string) {
            return captured.headers[name.toLowerCase()];
        },
        writeHead(status: number, headers?: Record<string, string | string[]>) {
            captured.statusCode = status;
            if (headers) {
                for (const [key, value] of Object.entries(headers)) {
                    captured.headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
                }
            }
            return response;
        },
        end(chunk?: string | Buffer) {
            if (chunk !== undefined) {
                captured.bodyText += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
            }
            return response;
        }
    } as unknown as ServerResponse;

    const handled = await didHandleControlApiRequest(request, response, pathname, {
        repositoryRoot: options.repositoryRoot
    });
    assert.equal(handled, true);
    const body = captured.bodyText ? (JSON.parse(captured.bodyText) as Record<string, unknown>) : {};
    return { statusCode: captured.statusCode, headers: captured.headers, body };
}

function createFixtureRepository(): string {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-control-github-"));
    mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(
        path.join(root, ".github", "workflows", "_scheduler.yml"),
        'name: "scheduler"\non:\n  schedule:\n    - cron: "*/15 * * * *"\n  workflow_dispatch:\njobs:\n  plan-and-dispatch:\n    runs-on: ubuntu-latest\n'
    );
    writeFileSync(
        path.join(root, ".github", "workflows", "weights.json"),
        JSON.stringify(
            {
                jobs: [
                    {
                        id: "scheduler:plan-and-dispatch",
                        workflowId: "_scheduler.yml",
                        jobId: "plan-and-dispatch",
                        name: "Scheduled Prompt Dispatch",
                        description: "Plans and dispatches scheduled prompts.",
                        enabled: true
                    }
                ],
                agents: [{ name: "mini-max", weight: 2, cadenceTicks: 1, category: ["code"] }],
                prompts: [{ name: "dry", path: ".rulesync/commands/dry.md", category: "code", complexity: 1, weight: 1 }],
                repositories: [
                    { workspaceId: "SimulatorLife/AutoDev", weight: 0 },
                    { workspaceId: "SimulatorLife/RacingGame", weight: 1 }
                ]
            },
            null,
            2
        )
    );
    writeFileSync(
        path.join(root, "config", "workspaces.json"),
        JSON.stringify(
            {
                schema: "autodev-workspaces-v1",
                workspaces: [
                    { id: "SimulatorLife/AutoDev", baseBranch: "main", enabled: true, agentRoles: null },
                    { id: "SimulatorLife/RacingGame", baseBranch: "main", enabled: true, agentRoles: null },
                    { id: "SimulatorLife/MissingPolicy", baseBranch: "main", enabled: true, agentRoles: null }
                ]
            },
            null,
            2
        )
    );
    return root;
}

test("Control API GitHub workflow and managed job enablement enforces auth, CAS, and post-write re-read", async () => {
    const savedEnvironment = {
        AUTODEV_CONTROL_API_TOKEN: process.env.AUTODEV_CONTROL_API_TOKEN,
        AUTODEV_CONTROL_OPERATORS: process.env.AUTODEV_CONTROL_OPERATORS,
        AUTODEV_CONTROL_VIEWERS: process.env.AUTODEV_CONTROL_VIEWERS,
        AUTODEV_GITHUB_REPOSITORY: process.env.AUTODEV_GITHUB_REPOSITORY,
        AUTODEV_GITHUB_TOKEN: process.env.AUTODEV_GITHUB_TOKEN
    };
    const root = createFixtureRepository();

    let workflowState = "active";
    let isIgnoreNextDisable = false;

    const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

        if (method === "GET" && (url.includes("/actions/workflows?") || url.endsWith("/actions/workflows"))) {
            return Response.json({
                total_count: 1,
                workflows: [
                    {
                        id: 101,
                        name: "scheduler",
                        path: ".github/workflows/_scheduler.yml",
                        state: workflowState,
                        html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/_scheduler.yml",
                        created_at: "2026-01-01T00:00:00Z",
                        updated_at: "2026-01-02T00:00:00Z"
                    }
                ]
            });
        }
        if (method === "GET" && url.includes("/actions/runs")) {
            return Response.json({ total_count: 0, workflow_runs: [] });
        }
        if (method === "GET" && url.endsWith("/actions/workflows/101")) {
            return Response.json({
                id: 101,
                name: "scheduler",
                path: ".github/workflows/_scheduler.yml",
                state: workflowState,
                html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/_scheduler.yml",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-02T00:00:00Z"
            });
        }
        if (method === "PUT" && url.endsWith("/actions/workflows/101/disable")) {
            if (!isIgnoreNextDisable) workflowState = "disabled_manually";
            return new Response(null, { status: 204 });
        }
        if (method === "PUT" && url.endsWith("/actions/workflows/101/enable")) {
            workflowState = "active";
            return new Response(null, { status: 204 });
        }
        return new Response("Not Found", { status: 404 });
    };

    try {
        process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
        process.env.AUTODEV_CONTROL_OPERATORS = "operator-a";
        process.env.AUTODEV_CONTROL_VIEWERS = "viewer-a";
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_server_write_token";
        setGithubActionsAdapterForTests(new GithubActionsAdapter({ fetchFn: mockFetch }));

        // 1. GET /control/github returns v2 schema with scheduling & operator capabilities
        const readResponse = await invokeControlApi("GET", "/control/github", { role: "operator", repositoryRoot: root });
        assert.equal(readResponse.statusCode, 200);
        const parsedRead = controlApiGithubResponseSchema.parse(readResponse.body);
        assert.equal(parsedRead.schema, CONTROL_API_GITHUB_SCHEMA_ID);
        assert.equal(parsedRead.capabilities.workflowEnablement.available, true);
        assert.equal(parsedRead.capabilities.managedJobEnablement.available, true);
        assert.equal(parsedRead.scheduling.status, "valid");
        assert.equal(parsedRead.scheduling.repositories.length, 3);
        const initialRevision = parsedRead.scheduling.revision!;

        // 2. Viewer is forbidden from mutating workflows or jobs
        const viewerWf = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "viewer",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(viewerWf.statusCode, 403);

        const viewerJob = await invokeControlApi("PATCH", "/control/github/jobs/scheduler%3Aplan-and-dispatch", {
            role: "viewer",
            body: { enabled: false, expectedRevision: initialRevision },
            repositoryRoot: root
        });
        assert.equal(viewerJob.statusCode, 403);

        // 3. Operator disables workflow -> succeeds and confirms via independent getWorkflow re-read
        const disableWf = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(disableWf.statusCode, 200);
        const parsedWfPatch = controlApiGithubWorkflowEnablementPatchResponseSchema.parse(disableWf.body);
        assert.equal(parsedWfPatch.schema, CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID);
        assert.equal(parsedWfPatch.observedState, "disabled_manually");
        assert.equal(parsedWfPatch.confirmed, true);

        // 4. Stale expectedState returns 409 Conflict
        const staleWf = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(staleWf.statusCode, 409);

        // 5. Re-enable and then simulate unconfirmed write -> 502 (never false success)
        const enableWf = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: true, expectedState: "disabled_manually" },
            repositoryRoot: root
        });
        assert.equal(enableWf.statusCode, 200);

        isIgnoreNextDisable = true;
        const unconfirmedWf = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(unconfirmedWf.statusCode, 502);
        isIgnoreNextDisable = false;

        // 6. Unknown workflow ID and extra fields are rejected
        const unknownWf = await invokeControlApi("PATCH", "/control/github/workflows/not-a-workflow.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(unknownWf.statusCode, 404);

        const extraFieldsWf = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active", ref: "main" },
            repositoryRoot: root
        });
        assert.equal(extraFieldsWf.statusCode, 400);

        // 7. Missing server token refuses workflow write with 403
        delete process.env.AUTODEV_GITHUB_TOKEN;
        const noTokenWf = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(noTokenWf.statusCode, 403);

        // 8. Managed job enablement writes weights.json with CAS and rejects stale revision
        const disableJob = await invokeControlApi("PATCH", "/control/github/jobs/scheduler%3Aplan-and-dispatch", {
            role: "operator",
            body: { enabled: false, expectedRevision: initialRevision },
            repositoryRoot: root
        });
        assert.equal(disableJob.statusCode, 200);
        const parsedJobPatch = controlApiGithubManagedJobPatchResponseSchema.parse(disableJob.body);
        assert.equal(parsedJobPatch.schema, CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID);
        assert.equal(parsedJobPatch.observedEnabled, false);
        assert.equal(parsedJobPatch.confirmed, true);
        assert.equal(parsedJobPatch.policyScope, "local_checkout");
        assert.equal(parsedJobPatch.remoteApplied, false);

        const staleJob = await invokeControlApi("PATCH", "/control/github/jobs/scheduler%3Aplan-and-dispatch", {
            role: "operator",
            body: { enabled: true, expectedRevision: initialRevision },
            repositoryRoot: root
        });
        assert.equal(staleJob.statusCode, 409);

        // 9. Unsupported dispatch/method routes are rejected
        const badMethod = await invokeControlApi("POST", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: {},
            repositoryRoot: root
        });
        assert.equal(badMethod.statusCode, 405);

        const dispatchRoute = await invokeControlApi("POST", "/control/github/workflows/_scheduler.yml/dispatch", {
            role: "operator",
            body: {},
            repositoryRoot: root
        });
        assert.equal(dispatchRoute.statusCode, 404);
    } finally {
        setGithubActionsAdapterForTests(null);
        for (const [key, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true });
    }
});

test("Workflow enablement rejects basename-only matches, rejects ambiguous paths, and invalidates cache on failed writes", async () => {
    const savedEnvironment = {
        AUTODEV_CONTROL_API_TOKEN: process.env.AUTODEV_CONTROL_API_TOKEN,
        AUTODEV_CONTROL_OPERATORS: process.env.AUTODEV_CONTROL_OPERATORS,
        AUTODEV_GITHUB_REPOSITORY: process.env.AUTODEV_GITHUB_REPOSITORY,
        AUTODEV_GITHUB_TOKEN: process.env.AUTODEV_GITHUB_TOKEN
    };
    const root = createFixtureRepository();

    let mode: "basename_only" | "ambiguous" | "reobserved_mismatch" | "put_failure" = "basename_only";
    let listCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

        if (method === "GET" && (url.includes("/actions/workflows?") || url.endsWith("/actions/workflows"))) {
            listCalls += 1;
            if (mode === "basename_only") {
                return Response.json({
                    total_count: 1,
                    workflows: [
                        {
                            id: 201,
                            name: "scheduler",
                            path: "other/dir/_scheduler.yml",
                            state: "active",
                            html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/201",
                            created_at: "2026-01-01T00:00:00Z",
                            updated_at: "2026-01-02T00:00:00Z"
                        }
                    ]
                });
            }
            if (mode === "ambiguous") {
                return Response.json({
                    total_count: 2,
                    workflows: [
                        {
                            id: 201,
                            name: "scheduler",
                            path: ".github/workflows/_scheduler.yml",
                            state: "active",
                            html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/201",
                            created_at: "2026-01-01T00:00:00Z",
                            updated_at: "2026-01-02T00:00:00Z"
                        },
                        {
                            id: 202,
                            name: "scheduler-dup",
                            path: ".github/workflows/_scheduler.yml",
                            state: "active",
                            html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/202",
                            created_at: "2026-01-01T00:00:00Z",
                            updated_at: "2026-01-02T00:00:00Z"
                        }
                    ]
                });
            }
            return Response.json({
                total_count: 1,
                workflows: [
                    {
                        id: 201,
                        name: "scheduler",
                        path: ".github/workflows/_scheduler.yml",
                        state: "active",
                        html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/201",
                        created_at: "2026-01-01T00:00:00Z",
                        updated_at: "2026-01-02T00:00:00Z"
                    }
                ]
            });
        }
        if (method === "GET" && url.includes("/actions/runs")) {
            return Response.json({ total_count: 0, workflow_runs: [] });
        }
        if (method === "PUT" && url.endsWith("/actions/workflows/201/disable")) {
            if (mode === "put_failure") {
                return Response.json({ message: "Internal error" }, { status: 500 });
            }
            return new Response(null, { status: 204 });
        }
        if (method === "GET" && url.endsWith("/actions/workflows/201")) {
            return Response.json({
                id: 201,
                name: "scheduler",
                path: mode === "reobserved_mismatch" ? "other/dir/_scheduler.yml" : ".github/workflows/_scheduler.yml",
                state: "disabled_manually",
                html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/201",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-02T00:00:00Z"
            });
        }
        return new Response("Not Found", { status: 404 });
    };

    try {
        process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
        process.env.AUTODEV_CONTROL_OPERATORS = "operator-a";
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_server_write_token";
        setGithubActionsAdapterForTests(new GithubActionsAdapter({ fetchFn: mockFetch }));

        // 1. Basename-only path match must be rejected (404), never mutated.
        mode = "basename_only";
        const basenameResponse = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(basenameResponse.statusCode, 404);

        // 2. Duplicate canonical path must be rejected as ambiguous (409).
        mode = "ambiguous";
        const ambiguousResponse = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(ambiguousResponse.statusCode, 409);

        // 3. Post-write re-read identity mismatch must fail unconfirmed (502).
        mode = "reobserved_mismatch";
        const mismatchResponse = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(mismatchResponse.statusCode, 502);

        // 4. Failed PUT still invalidates cache so next GET performs fresh read.
        mode = "put_failure";
        const beforeCalls = listCalls;
        const failResponse = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(failResponse.statusCode, 502);
        const afterGet = await invokeControlApi("GET", "/control/github", { role: "operator", repositoryRoot: root });
        assert.equal(afterGet.statusCode, 200);
        assert.ok(listCalls >= beforeCalls + 2, "failed write must not leave stale cached snapshot for subsequent GET");
    } finally {
        setGithubActionsAdapterForTests(null);
        for (const [key, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true });
    }
});
