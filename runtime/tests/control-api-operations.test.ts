import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_OPERATIONS_PATH,
    didHandleAutoDevelopmentOperationsRequest,
    type AutoDevelopmentOperationAudit
} from "../src/control-api/operations.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "s".repeat(64);

async function withControlApiConfig<T>(run: () => Promise<T>): Promise<T> {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_VIEWERS = "viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "operator";
    try {
        return await run();
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previousViewers;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }
}

test("the Control API requires its bearer credential before admitting the Incur operations surface", async () => {
    const request = makeRequest("GET", CONTROL_API_OPERATIONS_PATH + "/openapi.json");
    Object.assign(request.headers, {
        authorization: "Bearer invalid",
        "x-autodev-actor": "viewer"
    });
    const response = responseRecorder();

    await withControlApiConfig(() => didHandleControlApiRequest(request, response, CONTROL_API_OPERATIONS_PATH + "/openapi.json"));

    assert.equal(response.statusCode, 401);
});

test("viewers receive the generated OpenAPI document but cannot mutate through the Control API", async () => {
    await withControlApiConfig(async () => {
        const specificationRequest = makeRequest("GET", CONTROL_API_OPERATIONS_PATH + "/openapi.json");
        Object.assign(specificationRequest.headers, {
            authorization: "Bearer " + SERVICE_TOKEN,
            "x-autodev-actor": "viewer"
        });
        const specificationResponse = responseRecorder();
        await didHandleControlApiRequest(specificationRequest, specificationResponse, CONTROL_API_OPERATIONS_PATH + "/openapi.json");
        assert.equal(specificationResponse.statusCode, 200);
        assert.equal(typeof responseBody(specificationResponse)?.openapi, "string");

        const mutationRoute = CONTROL_API_OPERATIONS_PATH + "/update-provider-routing";
        const mutationRequest = makeRequest("PATCH", mutationRoute, { provider: "codex", enabled: false });
        Object.assign(mutationRequest.headers, {
            authorization: "Bearer " + SERVICE_TOKEN,
            "x-autodev-actor": "viewer"
        });
        const mutationResponse = responseRecorder();
        await didHandleControlApiRequest(mutationRequest, mutationResponse, mutationRoute);
        assert.equal(mutationResponse.statusCode, 403);
    });
});

test("the Control API forwards an authenticated read through Incur and preserves query parameters", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/list-recent-sessions";
    const incoming = makeRequest("GET", route + "?limit=3");
    Object.assign(incoming.headers, {
        authorization: "Bearer private-service-token",
        "x-autodev-actor": "viewer"
    });
    let received: Request | undefined;
    const audit: AutoDevelopmentOperationAudit[] = [];

    const response = responseRecorder();
    const handled = await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            fetch: async (request) => {
                received = request;
                return Response.json({ ok: true, data: { limit: 3 } });
            },
            audit: (record) => audit.push(record)
        }
    );

    assert.equal(handled, true);
    assert.equal(received?.method, "GET");
    assert.equal(received?.url, "http://127.0.0.1/list-recent-sessions?limit=3");
    assert.equal(received?.headers.get("authorization"), null, "Control API credentials stay at the gateway");
    assert.equal(received?.headers.get("x-autodev-actor"), null);
    assert.equal(response.statusCode, 200);
    assert.equal((responseBody(response)?.data as { limit: number }).limit, 3);
    assert.deepEqual(audit, [], "read operations do not create mutation audit records");
});

test("operators reach the canonical Incur mutation handler and the Control API audits its outcome", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/update-provider-routing";
    const incoming = makeRequest("PATCH", route, {
        provider: "codex",
        scope: "subagent",
        priority: 1
    });
    Object.assign(incoming.headers, {
        authorization: "Bearer private-service-token",
        "x-autodev-actor": "operator"
    });
    let received: Request | undefined;
    const audit: AutoDevelopmentOperationAudit[] = [];

    const response = responseRecorder();
    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "operator", role: "operator" },
        {
            fetch: async (request) => {
                received = request;
                return Response.json({ ok: true });
            },
            audit: (record) => audit.push(record)
        }
    );

    assert.equal(received?.method, "PATCH");
    assert.equal(received?.url, "http://127.0.0.1/update-provider-routing");
    assert.deepEqual(await received?.json(), { provider: "codex", scope: "subagent", priority: 1 });
    assert.equal(received?.headers.get("authorization"), null);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(audit, [{ actor: { actor: "operator", role: "operator" }, operation: "update-provider-routing", outcome: "ok" }]);
});

test("viewers are refused before a mutating Incur operation executes", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/update-provider-routing";
    const incoming = makeRequest("PATCH", route, {
        provider: "codex",
        enabled: false
    });
    const audit: AutoDevelopmentOperationAudit[] = [];
    let called = false;
    const response = responseRecorder();

    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            fetch: async () => {
                called = true;
                return Response.json({ ok: true });
            },
            audit: (record) => audit.push(record)
        }
    );

    assert.equal(response.statusCode, 403);
    assert.equal(called, false);
    assert.equal(audit[0]?.outcome, "denied");
});

test("the Control API streams Incur MCP responses without buffering", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/mcp";
    const incoming = makeRequest("POST", route);
    Object.assign(incoming.headers, {
        accept: "application/json, text/event-stream",
        "x-autodev-actor": "operator"
    });
    const response = responseRecorder();
    const encoder = new TextEncoder();
    let releaseBody!: () => void;
    const firstChunk = "event: message\n";
    const secondChunk = 'data: {"jsonrpc":"2.0","id":1}\n\n';
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(firstChunk));
            void new Promise<void>((resolve) => {
                releaseBody = resolve;
            }).then(() => {
                controller.enqueue(encoder.encode(secondChunk));
                controller.close();
            });
        }
    });

    const pending = didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "operator", role: "operator" },
        { fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }) }
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const bytesBeforeStreamClose = response.body;
    releaseBody();
    await pending;

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-type"], "text/event-stream");
    assert.equal(bytesBeforeStreamClose, firstChunk, "the first event is forwarded before the MCP stream ends");
    assert.equal(response.body, firstChunk + secondChunk);
});

test("the Control API aborts Incur execution when the client disconnects", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/update-provider-routing";
    const incoming = makeRequest("PATCH", route, { provider: "codex", enabled: false });
    const response = responseRecorder();
    let forwardedSignal: AbortSignal | undefined;
    let markRequestStarted!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
        markRequestStarted = resolve;
    });

    const pending = didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "operator", role: "operator" },
        {
            fetch: async (request) => {
                forwardedSignal = request.signal;
                markRequestStarted();
                await new Promise<void>((resolve) => {
                    request.signal.addEventListener("abort", () => resolve(), { once: true });
                });
                return Response.json({ ok: true });
            }
        }
    );

    await requestStarted;
    response.emit("close");
    await pending;

    assert.equal(forwardedSignal?.aborted, true);
    assert.equal(response.statusCode, 0, "the gateway does not write to a disconnected client");
});
