import assert from "node:assert/strict";
import test from "node:test";

import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, PLAYTESTS_MAX_BATCH_ASSIGNMENTS } from "@simulatorlife/autodev-core";
import { NextRequest } from "next/server.js";

import { POST as POST_CANCEL } from "../app/api/playtesting/runs/[batchId]/cancel/route.ts";
import { GET as GET_STATUS } from "../app/api/playtesting/runs/[batchId]/route.ts";
import { GET as GET_REQUEST } from "../app/api/playtesting/runs/by-request/route.ts";
import { GET as GET_ACTIVE_RUNS, POST as POST_RUN } from "../app/api/playtesting/runs/route.ts";

const WORKSPACE_ID = "owner/game";
const API_PATH = "http://console.test/api/playtesting/runs";
const CONTROL_TOKEN = "r".repeat(64);

function operationResponse(data: unknown): Response {
    return Response.json({ ok: true, data, meta: { command: "playtesting.operation", duration: "0ms" } });
}

function operationFailure(status: number, code: string, message: string): Response {
    return Response.json({ error: { code, message } }, { status });
}

async function readOperationRequest(
    input: RequestInfo | URL,
    init?: RequestInit
): Promise<{
    readonly url: URL;
    readonly method: string;
    readonly body: unknown;
    readonly authorization: string | null;
    readonly actor: string | null;
}> {
    const request = input instanceof Request ? input.clone() : new Request(input, init);
    return {
        url: new URL(request.url),
        method: request.method,
        body: request.method === "GET" ? null : await request.json(),
        authorization: request.headers.get("authorization"),
        actor: request.headers.get("x-autodev-actor")
    };
}

function launchRequest(assignments: readonly unknown[]): Record<string, unknown> {
    return {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        mode: "adapter-accelerated",
        workspaceId: WORKSPACE_ID,
        requestId: "console-run-request-1",
        capabilityRevision: "a".repeat(64),
        operation: { kind: "batch", assignments }
    };
}

function postRunRequest(launch: unknown): NextRequest {
    const body = new URLSearchParams({ launchRequest: JSON.stringify(launch) });
    return new NextRequest(API_PATH, {
        method: "POST",
        headers: {
            accept: "application/json",
            origin: "http://console.test",
            host: "console.test",
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded"
        },
        body
    });
}

function postCancelRequest(): NextRequest {
    return new NextRequest(`${API_PATH}/batch-cancel/cancel`, {
        method: "POST",
        headers: {
            accept: "application/json",
            origin: "http://console.test",
            host: "console.test",
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({ workspaceId: WORKSPACE_ID })
    });
}

function restoreToken(): () => void {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = CONTROL_TOKEN;
    return () => {
        if (previousToken === undefined) {
            delete process.env.AUTODEV_CONTROL_API_TOKEN;
        } else {
            process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        }
    };
}

test("same-origin run form calls the canonical operation with the original launch request", async (t) => {
    const restore = restoreToken();
    t.after(restore);
    const assignment = { scenario: "tutorial", policy: "random", seed: "seed-1", maxSteps: 20 };
    const launch = launchRequest([assignment]);
    const captured: Awaited<ReturnType<typeof readOperationRequest>>[] = [];
    t.mock.method(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push(await readOperationRequest(input, init));
        return operationResponse({
            batchId: "batch-canonical-1",
            assignmentCount: 1,
            assignmentIds: ["a-0001"],
            sessions: [{ assignmentId: "a-0001", episodeId: "batch-canonical-1.a-0001" }],
            createdAt: "2026-10-12T00:00:00.000Z",
            status: "running"
        });
    }) as typeof fetch);

    const response = await POST_RUN(postRunRequest(launch));
    assert.equal(response.status, 202);
    const operation = captured[0]!;
    assert.deepEqual(
        {
            path: operation.url.pathname,
            method: operation.method,
            body: operation.body,
            authorization: operation.authorization,
            actor: operation.actor
        },
        {
            path: "/control/operations/playtesting/run",
            method: "POST",
            body: { launchRequest: launch },
            authorization: `Bearer ${CONTROL_TOKEN}`,
            actor: "autodev-local"
        }
    );
    const body = (await response.json()) as { readonly kind: string; readonly data: { readonly batchId: string } };
    assert.equal(body.kind, "ok");
    assert.equal(body.data.batchId, "batch-canonical-1");
    assert.equal(response.headers.get("cache-control"), "no-store");
});

test("run assignment limits are validated by the canonical operation", async (t) => {
    const restore = restoreToken();
    t.after(restore);
    const assignments = Array.from({ length: PLAYTESTS_MAX_BATCH_ASSIGNMENTS + 1 }, (_, index) => ({
        scenario: "tutorial",
        policy: "random",
        seed: `seed-${index + 1}`,
        maxSteps: 20
    }));
    const captured: Awaited<ReturnType<typeof readOperationRequest>>[] = [];
    t.mock.method(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push(await readOperationRequest(input, init));
        return operationFailure(400, "autodev_control_api_validation_error", "The batch exceeds its assignment limit.");
    }) as typeof fetch);

    const response = await POST_RUN(postRunRequest(launchRequest(assignments)));
    assert.equal(response.status, 400);
    const operation = captured[0]!;
    assert.equal(operation.url.pathname, "/control/operations/playtesting/run");
    assert.equal(
        (operation.body as { readonly launchRequest: { readonly operation: { readonly assignments: readonly unknown[] } } }).launchRequest.operation
            .assignments.length,
        PLAYTESTS_MAX_BATCH_ASSIGNMENTS + 1
    );
});

test("cross-origin run mutations stop at the Console boundary", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", (async () => {
        calls += 1;
        return operationResponse({});
    }) as typeof fetch);
    const request = postRunRequest(launchRequest([]));
    request.headers.set("origin", "http://attacker.test");

    const response = await POST_RUN(request);
    assert.equal(response.status, 403);
    assert.equal(calls, 0);
});

test("active-runs read calls the scoped canonical operation", async (t) => {
    const restore = restoreToken();
    t.after(restore);
    const captured: Awaited<ReturnType<typeof readOperationRequest>>[] = [];
    t.mock.method(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push(await readOperationRequest(input, init));
        return operationResponse({
            runs: [
                {
                    batchId: "batch-live-1",
                    assignmentCount: 1,
                    createdAt: "2026-10-12T00:00:00.000Z",
                    sessions: [{ assignmentId: "a-0001", episodeId: "batch-live-1.a-0001" }],
                    status: { batchId: "batch-live-1", status: "running", cancellationReason: null, result: null, error: null }
                }
            ]
        });
    }) as typeof fetch);

    const response = await GET_ACTIVE_RUNS(new NextRequest(`${API_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`));
    assert.equal(response.status, 200);
    const operation = captured[0]!;
    assert.equal(operation.url.pathname, "/control/operations/playtesting/activeRuns");
    assert.equal(operation.method, "POST");
    assert.deepEqual(operation.body, { workspaceId: WORKSPACE_ID });
    const body = (await response.json()) as {
        readonly kind: string;
        readonly data: { readonly runs: readonly { readonly status: { readonly status: string } }[] };
    };
    assert.equal(body.kind, "ok");
    assert.equal(body.data.runs[0]?.status.status, "running");
    assert.equal(response.headers.get("cache-control"), "no-store");

    const rejected = await GET_ACTIVE_RUNS(new NextRequest(`${API_PATH}?workspaceId=not-canonical`));
    assert.equal(rejected.status, 400);
});

test("active-runs output rejects a status for another batch", async (t) => {
    const restore = restoreToken();
    t.after(restore);
    t.mock.method(globalThis, "fetch", (async () =>
        operationResponse({
            runs: [
                {
                    batchId: "batch-a",
                    assignmentCount: 1,
                    createdAt: "2026-10-12T00:00:00.000Z",
                    sessions: [{ assignmentId: "a-0001", episodeId: "batch-a.a-0001" }],
                    status: { batchId: "batch-b", status: "running", cancellationReason: null, result: null, error: null }
                }
            ]
        })) as typeof fetch);

    const response = await GET_ACTIVE_RUNS(new NextRequest(`${API_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`));
    assert.equal(response.status, 502);
});

test("request recovery calls lookupRequest with the original workspace and request id", async (t) => {
    const restore = restoreToken();
    t.after(restore);
    const captured: Awaited<ReturnType<typeof readOperationRequest>>[] = [];
    t.mock.method(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push(await readOperationRequest(input, init));
        return operationResponse({
            state: "accepted",
            requestId: "console-recovery-1",
            batchId: "batch-recovered",
            assignmentCount: 1,
            assignmentIds: ["a-0001"],
            sessions: [{ assignmentId: "a-0001", episodeId: "batch-recovered.a-0001" }],
            createdAt: "2026-10-16T12:00:00.000Z",
            status: "completed"
        });
    }) as typeof fetch);

    const response = await GET_REQUEST(
        new NextRequest(`${API_PATH}/by-request?workspaceId=${encodeURIComponent(WORKSPACE_ID)}&requestId=console-recovery-1`)
    );
    assert.equal(response.status, 200);
    const operation = captured[0]!;
    assert.equal(operation.url.pathname, "/control/operations/playtesting/lookupRequest");
    assert.equal(operation.method, "POST");
    assert.deepEqual(operation.body, { workspaceId: WORKSPACE_ID, requestId: "console-recovery-1" });
    const body = (await response.json()) as { readonly data: { readonly requestId: string; readonly batchId: string } };
    assert.equal(body.data.requestId, "console-recovery-1");
    assert.equal(body.data.batchId, "batch-recovered");
    assert.equal(response.headers.get("cache-control"), "no-store");

    const invalid = await GET_REQUEST(new NextRequest(`${API_PATH}/by-request?workspaceId=${encodeURIComponent(WORKSPACE_ID)}&requestId=bad%20id`));
    assert.equal(invalid.status, 400);
});

test("status read calls wait with the selected workspace and batch", async (t) => {
    const restore = restoreToken();
    t.after(restore);
    const captured: Awaited<ReturnType<typeof readOperationRequest>>[] = [];
    t.mock.method(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push(await readOperationRequest(input, init));
        return operationResponse({ batchId: "batch-finished", status: "completed", cancellationReason: null, result: null, error: null });
    }) as typeof fetch);

    const response = await GET_STATUS(new NextRequest(`${API_PATH}/batch-finished?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`), {
        params: Promise.resolve({ batchId: "batch-finished" })
    });
    assert.equal(response.status, 200);
    const operation = captured[0]!;
    assert.equal(operation.url.pathname, "/control/operations/playtesting/wait");
    assert.deepEqual(operation.body, { workspaceId: WORKSPACE_ID, batchId: "batch-finished", waitMs: 0 });
    const body = (await response.json()) as { readonly data: { readonly batchId: string; readonly status: string } };
    assert.deepEqual(body.data, {
        batchId: "batch-finished",
        status: "completed",
        cancellationReason: null,
        result: null,
        error: null
    });
});

test("same-origin cancellation calls cancel and forwards its operation result", async (t) => {
    const restore = restoreToken();
    t.after(restore);
    const captured: Awaited<ReturnType<typeof readOperationRequest>>[] = [];
    t.mock.method(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push(await readOperationRequest(input, init));
        return operationResponse({ batchId: "batch-cancel", status: "cancelled", cancellationReason: "operator-requested" });
    }) as typeof fetch);

    const response = await POST_CANCEL(postCancelRequest(), { params: Promise.resolve({ batchId: "batch-cancel" }) });
    assert.equal(response.status, 202);
    const operation = captured[0]!;
    assert.equal(operation.url.pathname, "/control/operations/playtesting/cancel");
    assert.deepEqual(operation.body, { workspaceId: WORKSPACE_ID, batchId: "batch-cancel" });
    assert.equal(response.headers.get("cache-control"), "no-store");

    const body = (await response.json()) as { readonly data: { readonly status: string } };
    assert.equal(body.data.status, "cancelled");
});
