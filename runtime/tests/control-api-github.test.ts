import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

import { GITHUB_CONTROL_AUDIT_RESOURCE, setGithubActionsAdapterForTests } from "../src/control-api/github.ts";
import { getOperationHistory } from "../src/control-api/operation-audit.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { installControlApiCredential, makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";
import { EXECUTION_PARITY_FIXTURE_GROUPS } from "./support/operation-execution-parity-fixtures.ts";

const SERVICE_TOKEN = "test-control-service-token";
const GITHUB_WORKFLOWS_PATH = "/control/operations/get-github-workflows";
const GITHUB_WORKFLOW_ENABLEMENT_PATH = "/control/operations/update-github-workflow-enablement";
const GITHUB_MANAGED_JOB_PATH = "/control/operations/update-github-managed-job-enablement";

async function invokeControlApi(
    method: string,
    pathname: string,
    options: {
        readonly role?: "operator" | "viewer";
        readonly body?: unknown;
        readonly repositoryRoot: string;
    }
): Promise<{
    readonly statusCode: number;
    readonly headers: Record<string, string | number>;
    readonly body: Record<string, unknown>;
}> {
    const request = makeRequest(method, pathname, options.body as Record<string, unknown> | undefined);
    Object.assign(request.headers, {
        authorization: `Bearer ${SERVICE_TOKEN}`,
        "x-autodev-actor": options.role === "viewer" ? "viewer-a" : "operator-a",
        "x-autodev-actor-role": options.role ?? "operator"
    });
    const response = responseRecorder();
    const handled = await didHandleControlApiRequest(request, response, new URL(pathname, "http://autodev.test").pathname, {
        repositoryRoot: options.repositoryRoot
    });
    assert.equal(handled, true);
    return { statusCode: response.statusCode, headers: response.headers, body: responseBody(response) ?? {} };
}

/**
The payload of a successful canonical operation. The Control API answers an
operation with Incur's envelope, so the contract body is its `data`.
*/
function operationData(body: Record<string, unknown>): Record<string, unknown> {
    const data = body.data;
    assert.ok(typeof data === "object" && data !== null, "the operation envelope carries the contract body");
    return data as Record<string, unknown>;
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

function operationEnvironment(root: string, coordinatorSession: string): NodeJS.ProcessEnv {
    return {
        ...process.env,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: root,
        AUTODEV_INTERNAL_REPO_ROOT: root,
        AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession
    };
}

function createGithubActionsAdapter(): GithubActionsAdapter {
    const workflow = {
        id: 101,
        name: "scheduler",
        path: ".github/workflows/_scheduler.yml",
        state: "active",
        html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/_scheduler.yml",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z"
    };
    const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

        if (method === "GET" && url.endsWith("/actions/workflows/101")) return Response.json(workflow);
        if (method === "GET" && (url.includes("/actions/workflows?") || url.endsWith("/actions/workflows"))) {
            return Response.json({ total_count: 1, workflows: [workflow] });
        }
        if (method === "GET" && url.includes("/actions/runs")) return Response.json({ total_count: 0, workflow_runs: [] });
        return new Response("Not Found", { status: 404 });
    };
    return new GithubActionsAdapter({ fetchFn: mockFetch });
}

type OperationCli = ReturnType<typeof createAutoDevelopmentCli>;

async function cliOperationData(cli: OperationCli, operation: string, arguments_: readonly string[] = []): Promise<unknown> {
    const chunks: string[] = [];
    let status = 0;
    await cli.serve([operation, ...arguments_], {
        exit: (code) => {
            status = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    assert.equal(status, 0, `${operation} CLI succeeds`);
    const envelope = JSON.parse(chunks.join("")) as { readonly ok?: boolean; readonly data?: unknown };
    return envelope.ok === true ? envelope.data : envelope;
}

async function mcpOperationData(cli: OperationCli, operation: string, arguments_: Record<string, unknown>): Promise<unknown> {
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: operation, arguments: arguments_ }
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
    assert.notEqual(envelope.result?.isError, true, `${operation} MCP call succeeds`);
    const text = envelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(text);
    return JSON.parse(text) as unknown;
}

async function mcpToolNames(cli: OperationCli): Promise<readonly string[]> {
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
        })
    );
    assert.equal(response.status, 200);
    const envelope = (await response.json()) as {
        readonly result?: { readonly tools?: readonly { readonly name: string }[] };
    };
    assert.ok(envelope.result?.tools);
    return envelope.result.tools.map((tool) => tool.name);
}

function isManagedJobEnabled(root: string): boolean {
    const policy = JSON.parse(readFileSync(path.join(root, ".github", "workflows", "weights.json"), "utf8")) as {
        readonly jobs?: readonly { readonly id: string; readonly enabled: boolean }[];
    };
    const job = policy.jobs?.find((candidate) => candidate.id === "scheduler:plan-and-dispatch");
    assert.ok(job);
    return job.enabled;
}

test("Control API GitHub workflow and managed job enablement enforces auth, CAS, and post-write re-read", async () => {
    const savedEnvironment = {
        AUTODEV_GITHUB_REPOSITORY: process.env.AUTODEV_GITHUB_REPOSITORY,
        AUTODEV_GITHUB_TOKEN: process.env.AUTODEV_GITHUB_TOKEN,
        AUTODEV_DISABLE_KEYCHAIN: process.env.AUTODEV_DISABLE_KEYCHAIN,
        AUTODEV_OPENLIT_SECRET_FILE: process.env.AUTODEV_OPENLIT_SECRET_FILE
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

    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: "operator-a", viewers: "viewer-a" });
    try {
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_server_write_token";
        setGithubActionsAdapterForTests(new GithubActionsAdapter({ fetchFn: mockFetch }));

        // 1. The canonical read returns the v2 schema with scheduling & operator capabilities
        const readResponse = await invokeControlApi("GET", GITHUB_WORKFLOWS_PATH, { role: "operator", repositoryRoot: root });
        assert.equal(readResponse.statusCode, 200);
        assert.equal(readResponse.headers["cache-control"], "no-store");
        const parsedRead = controlApiGithubResponseSchema.parse(operationData(readResponse.body));
        assert.equal(parsedRead.schema, CONTROL_API_GITHUB_SCHEMA_ID);
        assert.equal(parsedRead.capabilities.workflowEnablement.available, true);
        assert.equal(parsedRead.capabilities.managedJobEnablement.available, true);
        assert.equal(parsedRead.scheduling.status, "valid");
        assert.equal(parsedRead.scheduling.repositories.length, 3);
        const initialRevision = parsedRead.scheduling.revision!;

        // 2. A viewer reads the catalog without write capabilities and cannot mutate
        const viewerRead = await invokeControlApi("GET", GITHUB_WORKFLOWS_PATH, { role: "viewer", repositoryRoot: root });
        assert.equal(viewerRead.statusCode, 200);
        const parsedViewerRead = controlApiGithubResponseSchema.parse(operationData(viewerRead.body));
        assert.equal(parsedViewerRead.capabilities.workflowEnablement.available, false);
        assert.equal(parsedViewerRead.capabilities.workflowEnablement.reason, "Operator role is required to change GitHub workflow enablement.");
        assert.equal(parsedViewerRead.capabilities.managedJobEnablement.available, false);

        const viewerWf = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "viewer",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(viewerWf.statusCode, 403);

        const viewerJob = await invokeControlApi("PATCH", GITHUB_MANAGED_JOB_PATH, {
            role: "viewer",
            body: { jobId: "scheduler:plan-and-dispatch", enabled: false, expectedRevision: initialRevision },
            repositoryRoot: root
        });
        assert.equal(viewerJob.statusCode, 403);

        for (const action of ["patch_github_workflow_enablement", "patch_github_managed_job_enablement"]) {
            const viewerAudit = getOperationHistory(GITHUB_CONTROL_AUDIT_RESOURCE).find(
                (entry) => entry.action === action && entry.actor === "viewer-a" && entry.outcome === "denied"
            );
            assert.ok(viewerAudit, `${action} viewer denial is audited`);
            assert.equal(viewerAudit.resource, GITHUB_CONTROL_AUDIT_RESOURCE);
            assert.equal(viewerAudit.reason, "operator_required");
        }

        const oversizedWorkflowBody = {
            workflowId: "_scheduler.yml",
            enabled: false,
            expectedState: "active",
            padding: "x".repeat(4096)
        };
        assert.ok(Buffer.byteLength(JSON.stringify(oversizedWorkflowBody), "utf8") > 4096);
        const oversizedWorkflow = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: oversizedWorkflowBody,
            repositoryRoot: root
        });
        assert.equal(oversizedWorkflow.statusCode, 413);
        assert.equal((oversizedWorkflow.body.error as { readonly code: string }).code, "autodev_control_api_payload_too_large");
        const oversizedWorkflowAudit = getOperationHistory().find(
            (entry) =>
                entry.action === "patch_github_workflow_enablement" &&
                entry.actor === "operator-a" &&
                entry.outcome === "error" &&
                entry.reason === "autodev_control_api_payload_too_large"
        );
        assert.ok(oversizedWorkflowAudit, "an oversized GitHub mutation records its bounded-body rejection");
        assert.equal(oversizedWorkflowAudit.resource, GITHUB_CONTROL_AUDIT_RESOURCE);

        // 3. Operator disables workflow -> succeeds and confirms via independent getWorkflow re-read
        const disableWf = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(disableWf.statusCode, 200);
        const parsedWfPatch = controlApiGithubWorkflowEnablementPatchResponseSchema.parse(operationData(disableWf.body));
        assert.equal(parsedWfPatch.schema, CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID);
        assert.equal(parsedWfPatch.observedState, "disabled_manually");
        assert.equal(parsedWfPatch.confirmed, true);

        // 4. Stale expectedState returns 409 Conflict
        const staleWf = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(staleWf.statusCode, 409);
        assert.equal((staleWf.body.error as { readonly code: string }).code, "autodev_control_github_state_conflict");

        // 5. Re-enable and then simulate unconfirmed write -> 502 (never false success)
        const enableWf = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: true, expectedState: "disabled_manually" },
            repositoryRoot: root
        });
        assert.equal(enableWf.statusCode, 200);

        isIgnoreNextDisable = true;
        const unconfirmedWf = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(unconfirmedWf.statusCode, 502);
        isIgnoreNextDisable = false;

        // 6. Unknown workflow ID and extra fields are rejected
        const unknownWf = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "not-a-workflow.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(unknownWf.statusCode, 404);
        assert.equal((unknownWf.body.error as { readonly code: string }).code, "autodev_control_github_unknown_workflow");

        const extraFieldsWf = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active", ref: "main" },
            repositoryRoot: root
        });
        assert.equal(extraFieldsWf.statusCode, 400);

        // 7. Missing server token refuses workflow write with 403, even on a host with a real token.
        process.env.AUTODEV_DISABLE_KEYCHAIN = "1";
        process.env.AUTODEV_OPENLIT_SECRET_FILE = path.join(root, "fixture-secrets.env");
        delete process.env.AUTODEV_GITHUB_TOKEN;
        const noTokenWf = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(noTokenWf.statusCode, 403);
        assert.equal((noTokenWf.body.error as { readonly code: string }).code, "autodev_control_github_token_required");
        // The shared runtime resolver also supplies the server token without an environment override.
        writeFileSync(process.env.AUTODEV_OPENLIT_SECRET_FILE, "AUTODEV_GITHUB_TOKEN=ghp_server_write_token\n", { mode: 0o600 });
        const fileTokenRead = await invokeControlApi("GET", GITHUB_WORKFLOWS_PATH, { role: "operator", repositoryRoot: root });
        assert.equal(fileTokenRead.statusCode, 200);
        const fileTokenData = controlApiGithubResponseSchema.parse(operationData(fileTokenRead.body));
        assert.equal(fileTokenData.capabilities.workflowEnablement.available, true);
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_server_write_token";

        // 8. Managed job enablement writes weights.json with CAS and rejects stale revision
        const disableJob = await invokeControlApi("PATCH", GITHUB_MANAGED_JOB_PATH, {
            role: "operator",
            body: { jobId: "scheduler:plan-and-dispatch", enabled: false, expectedRevision: initialRevision },
            repositoryRoot: root
        });
        assert.equal(disableJob.statusCode, 200);
        const parsedJobPatch = controlApiGithubManagedJobPatchResponseSchema.parse(operationData(disableJob.body));
        assert.equal(parsedJobPatch.schema, CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID);
        assert.equal(parsedJobPatch.observedEnabled, false);
        assert.equal(parsedJobPatch.confirmed, true);
        assert.equal(parsedJobPatch.policyScope, "local_checkout");
        assert.equal(parsedJobPatch.remoteApplied, false);

        const staleJob = await invokeControlApi("PATCH", GITHUB_MANAGED_JOB_PATH, {
            role: "operator",
            body: { jobId: "scheduler:plan-and-dispatch", enabled: true, expectedRevision: initialRevision },
            repositoryRoot: root
        });
        assert.equal(staleJob.statusCode, 409);
        assert.equal((staleJob.body.error as { readonly code: string }).code, "autodev_control_github_job_revision_conflict");

        // 9. Unsupported methods and the retired Control API routes are rejected
        const badMethod = await invokeControlApi("POST", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: {},
            repositoryRoot: root
        });
        assert.equal(badMethod.statusCode, 405);

        const retiredCollection = await invokeControlApi("GET", "/control/github", { role: "operator", repositoryRoot: root });
        assert.equal(retiredCollection.statusCode, 404);
        assert.equal((retiredCollection.body.error as { readonly code: string }).code, "autodev_control_api_unknown_path");

        const retiredMutation = await invokeControlApi("PATCH", "/control/github/workflows/_scheduler.yml", {
            role: "operator",
            body: { enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(retiredMutation.statusCode, 404);

        // 10. The mutations keep their audit identity and record the confirmed state
        const workflowAudit = getOperationHistory("/control/github/workflows/_scheduler.yml");
        assert.ok(workflowAudit.length > 0, "a GitHub workflow mutation records its audit history");
        const successfulWorkflowAudit = workflowAudit.find(
            (entry) =>
                entry.action === "patch_github_workflow_enablement" &&
                entry.outcome === "ok" &&
                (entry.changes as { readonly enabled?: unknown } | null)?.enabled === false
        );
        assert.ok(successfulWorkflowAudit, "the successful workflow mutation keeps its audit action");
        assert.equal(successfulWorkflowAudit.actor, "operator-a");
        assert.deepEqual(successfulWorkflowAudit.changes, {
            workflowId: "_scheduler.yml",
            enabled: false,
            observedState: "disabled_manually"
        });
        const conflictAudit = workflowAudit.find((entry) => entry.action === "patch_github_workflow_enablement" && entry.outcome === "denied");
        assert.ok(conflictAudit, "a compare-and-swap conflict is audited as a denial");
        assert.equal(conflictAudit.reason, "autodev_control_github_state_conflict");

        const jobAudit = getOperationHistory("/control/github/jobs/scheduler:plan-and-dispatch");
        const successfulJobAudit = jobAudit.find((entry) => entry.action === "patch_github_managed_job_enablement" && entry.outcome === "ok");
        assert.ok(successfulJobAudit, "the successful managed job mutation keeps its audit action");
        assert.deepEqual(successfulJobAudit.changes, {
            jobId: "scheduler:plan-and-dispatch",
            enabled: false,
            revision: parsedJobPatch.revision
        });
    } finally {
        setGithubActionsAdapterForTests(null);
        for (const [key, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        restoreCredential();
        rmSync(root, { recursive: true, force: true });
    }
});

test("GitHub workflow catalog operation has the same CLI, MCP, and HTTP result", async () => {
    const savedEnvironment = {
        AUTODEV_GITHUB_REPOSITORY: process.env.AUTODEV_GITHUB_REPOSITORY,
        AUTODEV_GITHUB_TOKEN: process.env.AUTODEV_GITHUB_TOKEN
    };
    const root = createFixtureRepository();

    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: "operator-a", viewers: "viewer-a" });
    try {
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_server_write_token";
        setGithubActionsAdapterForTests(createGithubActionsAdapter());

        const environment = operationEnvironment(root, "github-operation-parity-test");
        const cli = createAutoDevelopmentCli({ environment, operatorActor: "operator-a" });

        const cliData = await cliOperationData(cli, "get-github-workflows", ["--json"]);
        const mcpData = await mcpOperationData(cli, "get-github-workflows", {});

        const httpResponse = await invokeControlApi("GET", GITHUB_WORKFLOWS_PATH, { role: "operator", repositoryRoot: root });
        assert.equal(httpResponse.statusCode, 200);
        const httpData = controlApiGithubResponseSchema.parse(operationData(httpResponse.body));
        assert.deepEqual(controlApiGithubResponseSchema.parse(cliData), httpData);
        assert.deepEqual(controlApiGithubResponseSchema.parse(mcpData), httpData);
    } finally {
        setGithubActionsAdapterForTests(null);
        for (const [key, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        restoreCredential();
        rmSync(root, { recursive: true, force: true });
    }
});

test("GitHub workflow enablement has the same CLI, MCP, and HTTP mutation result", async () => {
    const savedEnvironment = {
        AUTODEV_GITHUB_REPOSITORY: process.env.AUTODEV_GITHUB_REPOSITORY,
        AUTODEV_GITHUB_TOKEN: process.env.AUTODEV_GITHUB_TOKEN
    };
    const [cliRoot, mcpRoot, httpRoot] = [createFixtureRepository(), createFixtureRepository(), createFixtureRepository()];
    let workflowState = "active";
    const workflow = () => ({
        id: 101,
        name: "scheduler",
        path: ".github/workflows/_scheduler.yml",
        state: workflowState,
        html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/_scheduler.yml",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z"
    });
    const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        if (method === "GET" && (url.includes("/actions/workflows?") || url.endsWith("/actions/workflows"))) {
            return Response.json({ total_count: 1, workflows: [workflow()] });
        }
        if (method === "GET" && url.endsWith("/actions/workflows/101")) return Response.json(workflow());
        if (method === "GET" && url.includes("/actions/runs")) return Response.json({ total_count: 0, workflow_runs: [] });
        if (method === "PUT" && url.endsWith("/actions/workflows/101/disable")) {
            workflowState = "disabled_manually";
            return new Response(null, { status: 204 });
        }
        if (method === "PUT" && url.endsWith("/actions/workflows/101/enable")) {
            workflowState = "active";
            return new Response(null, { status: 204 });
        }
        return new Response("Not Found", { status: 404 });
    };

    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: "operator-a", viewers: "viewer-a" });
    try {
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_server_write_token";
        setGithubActionsAdapterForTests(new GithubActionsAdapter({ fetchFn: mockFetch }));

        const operation = EXECUTION_PARITY_FIXTURE_GROUPS["GitHub workflow enablement parity"]![0]!;
        const input = { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" };
        const cli = createAutoDevelopmentCli({
            environment: operationEnvironment(cliRoot, "github-workflow-enable-cli"),
            operatorActor: "operator-a"
        });
        const mcp = createAutoDevelopmentCli({
            environment: operationEnvironment(mcpRoot, "github-workflow-enable-mcp"),
            operatorActor: "operator-a"
        });

        const cliResult = controlApiGithubWorkflowEnablementPatchResponseSchema.parse(
            await cliOperationData(cli, operation, [
                "--workflow-id",
                input.workflowId,
                "--enabled",
                "false",
                "--expected-state",
                input.expectedState,
                "--json"
            ])
        );
        workflowState = "active";
        const mcpResult = controlApiGithubWorkflowEnablementPatchResponseSchema.parse(await mcpOperationData(mcp, operation, input));
        workflowState = "active";
        const httpResponse = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: input,
            repositoryRoot: httpRoot
        });
        assert.equal(httpResponse.statusCode, 200);
        const httpResult = controlApiGithubWorkflowEnablementPatchResponseSchema.parse(operationData(httpResponse.body));

        assert.deepEqual(mcpResult, cliResult);
        assert.deepEqual(httpResult, cliResult);
        assert.equal(cliResult.workflowId, input.workflowId);
        assert.equal(cliResult.enabled, false);
        assert.equal(cliResult.previousState, "active");
        assert.equal(cliResult.observedState, "disabled_manually");
        assert.equal(cliResult.confirmed, true);
        assert.equal(cliResult.actor, "operator-a");
    } finally {
        setGithubActionsAdapterForTests(null);
        for (const [key, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        restoreCredential();
        for (const root of [cliRoot, mcpRoot, httpRoot]) rmSync(root, { recursive: true, force: true });
    }
});

test("GitHub managed-job enablement has the same CLI, MCP, and HTTP mutation result", async () => {
    const savedEnvironment = {
        AUTODEV_GITHUB_REPOSITORY: process.env.AUTODEV_GITHUB_REPOSITORY,
        AUTODEV_GITHUB_TOKEN: process.env.AUTODEV_GITHUB_TOKEN
    };
    const [cliRoot, mcpRoot, httpRoot, viewerMcpRoot] = [
        createFixtureRepository(),
        createFixtureRepository(),
        createFixtureRepository(),
        createFixtureRepository()
    ];

    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: "operator-a", viewers: "viewer-a" });
    try {
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_server_write_token";
        setGithubActionsAdapterForTests(createGithubActionsAdapter());

        const operation = "update-github-managed-job-enablement";
        const jobId = "scheduler:plan-and-dispatch";
        const cli = createAutoDevelopmentCli({
            environment: operationEnvironment(cliRoot, "github-managed-job-cli"),
            operatorActor: "operator-a"
        });
        const mcp = createAutoDevelopmentCli({
            environment: operationEnvironment(mcpRoot, "github-managed-job-mcp"),
            operatorActor: "operator-a"
        });
        const viewerCli = createAutoDevelopmentCli({
            environment: operationEnvironment(cliRoot, "github-managed-job-viewer-cli"),
            operatorActor: null
        });
        const viewerMcp = createAutoDevelopmentCli({
            environment: operationEnvironment(viewerMcpRoot, "github-managed-job-viewer-mcp"),
            operatorActor: null
        });

        const cliCatalog = controlApiGithubResponseSchema.parse(await cliOperationData(cli, "get-github-workflows", ["--json"]));
        const mcpCatalog = controlApiGithubResponseSchema.parse(await mcpOperationData(mcp, "get-github-workflows", {}));
        const httpCatalogResponse = await invokeControlApi("GET", GITHUB_WORKFLOWS_PATH, {
            role: "operator",
            repositoryRoot: httpRoot
        });
        assert.equal(httpCatalogResponse.statusCode, 200);
        const httpCatalog = controlApiGithubResponseSchema.parse(operationData(httpCatalogResponse.body));

        const cliRevision = cliCatalog.scheduling.revision;
        assert.ok(cliRevision);
        assert.equal(mcpCatalog.scheduling.revision, cliRevision);
        assert.equal(httpCatalog.scheduling.revision, cliRevision);

        const viewerCliOutput: string[] = [];
        let viewerCliStatus = 0;
        await viewerCli.serve([operation, "--job-id", jobId, "--enabled", "false", "--expected-revision", cliRevision, "--json"], {
            exit: (code) => {
                viewerCliStatus = code;
            },
            stdout: (chunk) => {
                viewerCliOutput.push(chunk);
            }
        });
        assert.notEqual(viewerCliStatus, 0, "a CLI without an operator identity cannot mutate a managed job");
        assert.equal(isManagedJobEnabled(cliRoot), true);

        const viewerTools = await mcpToolNames(viewerMcp);
        assert.ok(!viewerTools.includes(operation), "the MCP server does not expose operator mutations to a viewer");
        const viewerHttp = await invokeControlApi("PATCH", GITHUB_MANAGED_JOB_PATH, {
            role: "viewer",
            body: { jobId, enabled: false, expectedRevision: httpCatalog.scheduling.revision },
            repositoryRoot: httpRoot
        });
        assert.equal(viewerHttp.statusCode, 403);
        assert.equal((viewerHttp.body.error as { readonly code: string }).code, "autodev_control_api_forbidden");
        assert.equal(isManagedJobEnabled(httpRoot), true);

        const cliResult = controlApiGithubManagedJobPatchResponseSchema.parse(
            await cliOperationData(cli, operation, ["--job-id", jobId, "--enabled", "false", "--expected-revision", cliRevision, "--json"])
        );
        const mcpResult = controlApiGithubManagedJobPatchResponseSchema.parse(
            await mcpOperationData(mcp, operation, {
                jobId,
                enabled: false,
                expectedRevision: mcpCatalog.scheduling.revision
            })
        );
        const httpResponse = await invokeControlApi("PATCH", GITHUB_MANAGED_JOB_PATH, {
            role: "operator",
            body: { jobId, enabled: false, expectedRevision: httpCatalog.scheduling.revision },
            repositoryRoot: httpRoot
        });
        assert.equal(httpResponse.statusCode, 200);
        const httpResult = controlApiGithubManagedJobPatchResponseSchema.parse(operationData(httpResponse.body));

        assert.deepEqual(mcpResult, cliResult);
        assert.deepEqual(httpResult, cliResult);
        assert.equal(cliResult.jobId, jobId);
        assert.equal(cliResult.enabled, false);
        assert.equal(cliResult.previous, true);
        assert.equal(cliResult.observedEnabled, false);
        assert.equal(cliResult.confirmed, true);
        assert.equal(cliResult.actor, "operator-a");
        assert.equal(isManagedJobEnabled(cliRoot), false);
        assert.equal(isManagedJobEnabled(mcpRoot), false);
        assert.equal(isManagedJobEnabled(httpRoot), false);
    } finally {
        setGithubActionsAdapterForTests(null);
        for (const [key, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        restoreCredential();
        for (const root of [cliRoot, mcpRoot, httpRoot, viewerMcpRoot]) {
            rmSync(root, { recursive: true, force: true });
        }
    }
});

test("GitHub workflow states come from Core's canonical vocabulary", async () => {
    const savedEnvironment = {
        AUTODEV_GITHUB_REPOSITORY: process.env.AUTODEV_GITHUB_REPOSITORY,
        AUTODEV_GITHUB_TOKEN: process.env.AUTODEV_GITHUB_TOKEN
    };
    const root = createFixtureRepository();

    let workflowState = "deleted";
    const workflow = () => ({
        id: 101,
        name: "scheduler",
        path: ".github/workflows/_scheduler.yml",
        state: workflowState,
        html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/_scheduler.yml",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z"
    });
    const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

        if (method === "GET" && (url.includes("/actions/workflows?") || url.endsWith("/actions/workflows"))) {
            return Response.json({ total_count: 1, workflows: [workflow()] });
        }
        if (method === "GET" && url.includes("/actions/runs")) {
            return Response.json({ total_count: 0, workflow_runs: [] });
        }
        if (method === "GET" && url.endsWith("/actions/workflows/101")) {
            return Response.json(workflow());
        }
        return new Response("Not Found", { status: 404 });
    };

    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: "operator-a" });
    try {
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_server_write_token";
        setGithubActionsAdapterForTests(new GithubActionsAdapter({ fetchFn: mockFetch }));

        // "deleted" is a state Core knows, so the read publishes it as it is.
        const deletedRead = await invokeControlApi("GET", GITHUB_WORKFLOWS_PATH, { role: "operator", repositoryRoot: root });
        assert.equal(deletedRead.statusCode, 200);
        const deletedData = controlApiGithubResponseSchema.parse(operationData(deletedRead.body));
        assert.equal(deletedData.workflows[0]?.actionsState, "deleted");

        // It is not a mutable state, so the write is refused before it reaches GitHub.
        const deletedWrite = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(deletedWrite.statusCode, 409);
        assert.equal((deletedWrite.body.error as { readonly code: string }).code, "autodev_control_github_state_not_mutable");

        // A state outside Core's vocabulary is published as unknown, never guessed at.
        workflowState = "paused";
        const unknownRead = await invokeControlApi("GET", GITHUB_WORKFLOWS_PATH, { role: "operator", repositoryRoot: root });
        assert.equal(unknownRead.statusCode, 200);
        const unknownData = controlApiGithubResponseSchema.parse(operationData(unknownRead.body));
        assert.equal(unknownData.workflows[0]?.actionsState, "unknown");
    } finally {
        setGithubActionsAdapterForTests(null);
        for (const [key, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        restoreCredential();
        rmSync(root, { recursive: true, force: true });
    }
});

test("Workflow enablement rejects basename-only matches, rejects ambiguous paths, and invalidates cache on failed writes", async () => {
    const savedEnvironment = {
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

    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: "operator-a" });
    try {
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_server_write_token";
        setGithubActionsAdapterForTests(new GithubActionsAdapter({ fetchFn: mockFetch }));

        // 1. Basename-only path match must be rejected (404), never mutated.
        mode = "basename_only";
        const basenameResponse = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(basenameResponse.statusCode, 404);
        assert.equal((basenameResponse.body.error as { readonly code: string }).code, "autodev_control_github_workflow_not_observed");

        // 2. Duplicate canonical path must be rejected as ambiguous (409).
        mode = "ambiguous";
        const ambiguousResponse = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(ambiguousResponse.statusCode, 409);
        assert.equal((ambiguousResponse.body.error as { readonly code: string }).code, "autodev_control_github_ambiguous_workflow");

        // 3. Post-write re-read identity mismatch must fail unconfirmed (502).
        mode = "reobserved_mismatch";
        const mismatchResponse = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(mismatchResponse.statusCode, 502);
        assert.equal((mismatchResponse.body.error as { readonly code: string }).code, "autodev_control_github_unconfirmed");

        // 4. Failed PUT still invalidates cache so next GET performs fresh read.
        mode = "put_failure";
        const beforeCalls = listCalls;
        const failResponse = await invokeControlApi("PATCH", GITHUB_WORKFLOW_ENABLEMENT_PATH, {
            role: "operator",
            body: { workflowId: "_scheduler.yml", enabled: false, expectedState: "active" },
            repositoryRoot: root
        });
        assert.equal(failResponse.statusCode, 502);
        const afterGet = await invokeControlApi("GET", GITHUB_WORKFLOWS_PATH, { role: "operator", repositoryRoot: root });
        assert.equal(afterGet.statusCode, 200);
        assert.ok(listCalls >= beforeCalls + 2, "failed write must not leave stale cached snapshot for subsequent GET");
    } finally {
        setGithubActionsAdapterForTests(null);
        for (const [key, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        restoreCredential();
        rmSync(root, { recursive: true, force: true });
    }
});

test("the pull request gate has the same CLI, MCP, and HTTP result, and reads only enabled GitHub workspaces", async (t) => {
    const head = "a".repeat(40);
    const root = createFixtureRepository();
    const savedToken = process.env.AUTODEV_GITHUB_TOKEN;
    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: "operator-a", viewers: "viewer-a" });
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: Request | URL | string, init?: RequestInit) => {
        requests.push(input instanceof Request ? input.url : String(input));
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer github-read-token");
        const commit = {
            oid: head,
            committedDate: "2026-12-31T00:00:00Z",
            statusCheckRollup: {
                state: "FAILURE",
                contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [{ __typename: "CheckRun", name: "gates", conclusion: "FAILURE", detailsUrl: null }]
                }
            }
        };
        const pullRequest = {
            number: 7,
            url: "https://github.com/SimulatorLife/RacingGame/pull/7",
            state: "OPEN",
            isDraft: false,
            isCrossRepository: false,
            mergeable: "MERGEABLE",
            reviewDecision: null,
            baseRefName: "main",
            headRefName: "autodev/fix-login",
            headRefOid: head,
            reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            commits: { nodes: [{ commit }] }
        };
        return Response.json({ data: { repository: { pullRequest } } });
    });
    try {
        process.env.AUTODEV_GITHUB_TOKEN = "github-read-token";
        const operation = EXECUTION_PARITY_FIXTURE_GROUPS["pull request gate parity"]![0]!;
        const workspaceId = "SimulatorLife/RacingGame";
        const cli = () => createAutoDevelopmentCli({ environment: operationEnvironment(root, "pull-request-gate"), operatorActor: null });

        const cliResult = await cliOperationData(cli(), operation, ["--workspace-id", workspaceId, "--number", "7", "--json"]);
        const mcpResult = await mcpOperationData(cli(), operation, { workspaceId, number: 7 });
        const query = new URLSearchParams({ workspaceId, number: "7" });
        const httpResponse = await invokeControlApi("GET", `/control/operations/${operation}?${query}`, { role: "viewer", repositoryRoot: root });
        assert.equal(httpResponse.statusCode, 200, JSON.stringify(httpResponse.body));

        assert.deepEqual(cliResult, {
            schema: "autodev-pull-request-gate-v1",
            workspaceId,
            number: 7,
            url: "https://github.com/SimulatorLife/RacingGame/pull/7",
            baseBranch: "main",
            headBranch: "autodev/fix-login",
            decision: "blocked",
            reasons: ["this head has no review verdict", "failing checks: gates"],
            expectedHeadSha: head,
            checks: "failure",
            failingChecks: [{ name: "gates", conclusion: "FAILURE", url: null }],
            didTimeOut: false
        });
        assert.deepEqual(mcpResult, cliResult);
        assert.deepEqual(operationData(httpResponse.body), cliResult);
        assert.deepEqual(new Set(requests), new Set(["https://api.github.com/graphql"]));

        const unknown = new URLSearchParams({ workspaceId: "SimulatorLife/Unlisted", number: "7" });
        const refused = await invokeControlApi("GET", `/control/operations/${operation}?${unknown}`, { role: "viewer", repositoryRoot: root });
        assert.equal(refused.statusCode, 404);
        assert.equal(requests.length, 3, "an unlisted repository is never read");
    } finally {
        if (savedToken === undefined) delete process.env.AUTODEV_GITHUB_TOKEN;
        else process.env.AUTODEV_GITHUB_TOKEN = savedToken;
        restoreCredential();
        rmSync(root, { recursive: true, force: true });
    }
});
