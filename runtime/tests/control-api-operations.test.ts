import assert from "node:assert/strict";
import test from "node:test";

import { Cli, Openapi, z } from "incur";

import {
    type AutoDevelopmentOperationAudit,
    CONTROL_API_OPERATIONS_PATH,
    didHandleAutoDevelopmentOperationsRequest
} from "../src/control-api/operations.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "s".repeat(64);
const operationsCli = createAutoDevelopmentCli({ environment: process.env });
const readOnlyPostCli = Cli.create("operations").command("compare-session-investigations", {
    options: z.object({ beforeSessionId: z.string() }).strict(),
    mcp: { annotations: { readOnlyHint: true } },
    run: ({ options }) => options
});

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
            cli: operationsCli,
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

test("viewers can POST an Incur read-only operation even when OpenAPI classifies its route as POST", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/compare-session-investigations";
    const incoming = makeRequest("POST", route, { beforeSessionId: "before" });
    const response = responseRecorder();
    const audit: AutoDevelopmentOperationAudit[] = [];
    let received: Request | undefined;

    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: readOnlyPostCli,
            fetch: async (request) => {
                received = request;
                return Response.json({ ok: true });
            },
            audit: (record) => audit.push(record)
        }
    );

    assert.equal(received?.method, "POST");
    assert.deepEqual(await received?.json(), { beforeSessionId: "before" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(audit, [], "MCP readOnlyHint, not the HTTP verb, defines the viewer policy");
});

test("viewer MCP tool calls follow Incur readOnlyHint annotations", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/mcp";
    const readIncoming = makeRequest("POST", route, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
            name: "get-session-investigation-comparison",
            arguments: { beforeSessionId: "before", afterSessionId: "after" }
        }
    });
    const readResponse = responseRecorder();
    const readAudit: AutoDevelopmentOperationAudit[] = [];
    let readCall: Request | undefined;

    await didHandleAutoDevelopmentOperationsRequest(
        readIncoming,
        readResponse,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: operationsCli,
            fetch: async (request) => {
                readCall = request;
                return Response.json({ ok: true });
            },
            audit: (record) => readAudit.push(record)
        }
    );

    assert.equal(readResponse.statusCode, 200);
    assert.equal(readCall?.method, "POST");
    assert.equal((await readCall?.json() as { method: string }).method, "tools/call");
    assert.deepEqual(readAudit, []);

    const writeIncoming = makeRequest("POST", route, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "update-provider-routing", arguments: { provider: "codex" } }
    });
    const writeResponse = responseRecorder();
    const writeAudit: AutoDevelopmentOperationAudit[] = [];
    let writeCalled = false;

    await didHandleAutoDevelopmentOperationsRequest(
        writeIncoming,
        writeResponse,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: operationsCli,
            fetch: async () => {
                writeCalled = true;
                return Response.json({ ok: true });
            },
            audit: (record) => writeAudit.push(record)
        }
    );

    assert.equal(writeResponse.statusCode, 403);
    assert.equal(writeCalled, false);
    assert.deepEqual(writeAudit, [
        { actor: { actor: "viewer", role: "viewer" }, operation: "update-provider-routing", outcome: "denied" }
    ]);
});

test("unsupported HTTP methods on generated routes return their Incur-derived Allow method", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/list-recent-sessions";
    const incoming = makeRequest("PATCH", route);
    const response = responseRecorder();
    const audit: AutoDevelopmentOperationAudit[] = [];
    let fetched = false;

    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: operationsCli,
            fetch: async () => {
                fetched = true;
                return new Response(null, { status: 404 });
            },
            audit: (record) => audit.push(record)
        }
    );

    assert.equal(fetched, false, "unsupported methods are rejected at the gateway before an operation runs");
    assert.equal(response.statusCode, 405);
    assert.equal(response.headers.allow, "GET");
    assert.deepEqual(audit, []);
});

test("Incur OpenAPI and HTTP handling use Zod input defaults and repeated query values", async () => {
    const cli = Cli.create("query-contract").command("get-query", {
        options: z
            .object({
                id: z.string(),
                includeEfficiency: z.boolean().default(true),
                tags: z.array(z.string()).optional()
            })
            .strict(),
        run: ({ options }) => options
    });
    const operation = (Openapi.fromCli(cli).paths?.["/get-query"] as unknown as {
        readonly get: {
            readonly parameters: Array<{
                readonly name: string;
                readonly required?: boolean;
                readonly schema?: { readonly type?: string; readonly default?: unknown };
            }>;
        };
    }).get;
    const parameters = new Map(operation.parameters.map((parameter) => [parameter.name, parameter]));

    assert.equal(parameters.get("id")?.required, true);
    assert.equal(parameters.get("includeEfficiency")?.required, undefined);
    assert.equal(parameters.get("includeEfficiency")?.schema?.default, true);
    assert.equal(parameters.get("tags")?.schema?.type, "array");

    const response = await cli.fetch(new Request("http://127.0.0.1/get-query?id=session&tags=first&tags=second"));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as { data: unknown }).data, {
        id: "session",
        includeEfficiency: true,
        tags: ["first", "second"]
    });

    const duplicateScalar = await cli.fetch(new Request("http://127.0.0.1/get-query?id=first&id=second"));
    assert.equal(duplicateScalar.status, 400);
});
test("the Control API preserves temporary-unavailability HTTP statuses from canonical Incur errors", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/list-recent-sessions";
    for (const code of ["autodev_task_lookup_unavailable", "autodev_chatgpt_lookup_store_unavailable"]) {
        const incoming = makeRequest("GET", route);
        const response = responseRecorder();
        const payload = { ok: false, error: { code, message: "The lookup store is unavailable." } };

        await didHandleAutoDevelopmentOperationsRequest(
            incoming,
            response,
            route,
            { actor: "viewer", role: "viewer" },
            { cli: operationsCli, fetch: async () => Response.json(payload, { status: 500 }) }
        );

        assert.equal(response.statusCode, 503);
        assert.deepEqual(responseBody(response), payload, "the HTTP adapter changes status while preserving the Incur error body");
    }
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
            cli: operationsCli,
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
            cli: operationsCli,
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
        { cli: operationsCli, fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }) }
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
            cli: operationsCli,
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
