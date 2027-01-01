import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { type UsageFilterSelection, usageOperationResponseSchema, type UsageSnapshot } from "@simulatorlife/autodev-core";
import type { OpenLITUsageResult } from "@simulatorlife/autodev-data/usage";

import {
    createUsageOperationDefinition,
    USAGE_TELEMETRY_TTL_MS,
    usageOperationOptionsSchema,
    UsageTelemetryReader
} from "../src/operations/usage.ts";

const selection: UsageFilterSelection = {
    range: "7D",
    values: { provider: ["openai"] }
};

const successfulRead: OpenLITUsageResult = {
    kind: "ok",
    data: {} as UsageSnapshot
};

function deferred<T>(): {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
} {
    const { promise, resolve } = Promise.withResolvers<T>();
    return { promise, resolve };
}

const readRuntimeStatus = async (): Promise<never> => {
    throw new Error("only the active-session refresh reads the live status");
};

test("get-usage defaults range, filters, and wait behavior from its canonical schema", () => {
    const options = usageOperationOptionsSchema.parse({
        scope: "dashboard-refresh",
        range: "not-a-range"
    });

    assert.equal(options.range, "24H");
    assert.equal(options.waitForResult, true);
    assert.deepEqual(options.workspace, []);
    assert.deepEqual(options.provider, []);
    assert.equal(USAGE_TELEMETRY_TTL_MS, 300_000);
});

test("get-usage validates provider identity and tool date bounds", () => {
    assert.equal(
        usageOperationOptionsSchema.safeParse({
            scope: "provider-usage",
            provider: ["invalid provider"]
        }).success,
        false
    );
    assert.equal(
        usageOperationOptionsSchema.safeParse({
            scope: "provider-usage",
            provider: ["p".repeat(129)]
        }).success,
        false
    );
    assert.equal(
        usageOperationOptionsSchema.safeParse({
            scope: "tool-usage",
            startDate: "2026-12-1",
            endDate: "2026-12-01"
        }).success,
        false
    );
    assert.equal(
        usageOperationOptionsSchema.safeParse({
            scope: "tool-usage",
            startDate: "2026-12-01",
            endDate: "2026-12-31"
        }).success,
        true
    );
});

test("get-usage validates scoped IDs, ranges, pagination, and scope-specific fields", () => {
    const validSession = { scope: "session-spans", sessionId: "local:usage-session" };
    const validGoal = { scope: "goal-usage", goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" };
    const validTrace = { scope: "trace-detail", spanId: "0123456789abcdef" };

    assert.deepEqual(
        {
            limit: usageOperationOptionsSchema.parse(validSession).limit,
            offset: usageOperationOptionsSchema.parse(validSession).offset,
            sortDirection: usageOperationOptionsSchema.parse(validSession).sortDirection
        },
        { limit: 50, offset: 0, sortDirection: "desc" }
    );
    assert.equal(usageOperationOptionsSchema.safeParse({ scope: "session-spans", sessionId: "process-fallback" }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ scope: "goal-usage", goalId: "not-a-goal" }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ scope: "trace-detail", spanId: "0000000000000000" }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validSession, goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validGoal, spanId: "0123456789abcdef" }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validTrace, sessionId: "local:usage-session" }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validGoal, limit: 100 }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validTrace, range: "7D" }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validSession, limit: 201 }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validSession, offset: 100_001 }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validSession, range: "ACTIVE_SESSIONS" }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validGoal, range: "ACTIVE_SESSIONS" }).success, false);
    assert.equal(usageOperationOptionsSchema.safeParse({ ...validSession, range: "CUSTOM", startDate: "2026-12-1" }).success, false);
});

test("get-usage rejects the active-session range for historical dashboard scopes", () => {
    for (const scope of ["snapshot", "dashboard-read", "dashboard-refresh"] as const) {
        assert.equal(
            usageOperationOptionsSchema.safeParse({ scope, range: "ACTIVE_SESSIONS" }).success,
            false,
            scope + " does not accept the active-session range"
        );
    }
    assert.equal(
        usageOperationOptionsSchema.safeParse({ scope: "active-sessions-refresh", range: "ACTIVE_SESSIONS" }).success,
        true,
        "the active-session scope accepts its own range"
    );
});

test("get-usage normalizes filter values before the source query", async () => {
    let loadedSelection: UsageFilterSelection | undefined;
    const reader = new UsageTelemetryReader(async (requestSelection) => {
        loadedSelection = requestSelection;
        return { kind: "unreachable" };
    });
    const operation = createUsageOperationDefinition({ readRuntimeStatus, reader, now: () => Date.parse("2026-12-14T12:00:00.000Z") });
    const values = ["  first  ", "first", "x".repeat(300), ...Array.from({ length: 35 }, (_, index) => " value-" + index + " ")];
    const options = usageOperationOptionsSchema.parse({ scope: "snapshot", workspace: values });
    const expectedValues = ["first", "x".repeat(256), ...Array.from({ length: 30 }, (_, index) => "value-" + index)];

    assert.equal(options.workspace.length, 32);
    assert.deepEqual(options.workspace, expectedValues);

    await operation.run({ options });

    assert.deepEqual(loadedSelection?.values.workspace, expectedValues);
});

test("get-usage returns a schema-valid unavailable envelope for an OpenLIT source failure", async () => {
    const reader = new UsageTelemetryReader(
        async () => ({ kind: "unreachable" }),
        () => Date.parse("2026-12-14T12:00:00.000Z")
    );
    const operation = createUsageOperationDefinition({ readRuntimeStatus, reader, now: () => Date.parse("2026-12-14T12:00:00.000Z") });
    const options = usageOperationOptionsSchema.parse({ scope: "snapshot" });

    const result = await operation.run({ options });

    assert.equal(usageOperationResponseSchema.safeParse(result).success, true);
    if (result.scope !== "snapshot" || result.status !== "error") {
        assert.fail("an unavailable OpenLIT snapshot returns the canonical snapshot error envelope");
    }
    assert.equal(result.failureCode, "autodev_openlit_usage_unreachable");
    assert.match(result.failureMessage, /configured OpenLIT Usage endpoint/u);
    assert.doesNotMatch(JSON.stringify(result), /usage-page-test-token|secret-value/u);
});

test("get-usage reads v7 session, goal, and trace detail through the Runtime-owned client", async (t) => {
    const captured: Array<{
        readonly method: string | undefined;
        readonly path: string | undefined;
        readonly authorization: string | undefined;
        readonly body: unknown;
    }> = [];
    const spanId = "0123456789abcdef";
    const traceId = "0123456789abcdef0123456789abcdef";
    const sessionId = "local:usage-session";
    const goalId = "45ea1579-ef8a-4706-a3d9-b251e65fccd3";
    const server = createServer((request, response) => {
        let requestBody = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
            requestBody += chunk;
        });
        request.on("end", () => {
            const payload = requestBody ? (JSON.parse(requestBody) as Record<string, unknown>) : undefined;
            captured.push({
                method: request.method,
                path: request.url,
                authorization: request.headers.authorization,
                body: payload
            });
            let body: unknown;
            if (request.url === "/api/autodev/usage/session") {
                const limit = typeof payload?.limit === "number" ? payload.limit : 50;
                const offset = typeof payload?.offset === "number" ? payload.offset : 0;
                body = {
                    schema: "autodev-openlit-session-usage-v9",
                    status: "observed",
                    partial: false,
                    total: offset + 2,
                    limit,
                    offset,
                    hasMore: true,
                    estimatedCostUsd: 0.001,
                    toolCalls: { status: "observed", partial: false, rows: [] },
                    providerToolActivity: { status: "not-reported" },
                    toolElapsedMs: 5900,
                    skillReads: { status: "observed", partial: false, rows: [] },
                    spans: [
                        {
                            spanId,
                            traceId,
                            parentSpanId: null,
                            operationName: "chat",
                            timestamp: "2026-12-14T12:00:00.000Z",
                            durationNs: 1_000_000,
                            statusCode: "OK",
                            provider: "claude",
                            conversationId: "codex-thread-123",
                            requestedModel: "autodev/orchestrator",
                            reasoningEffort: null,
                            role: "orchestrator",
                            workspace: "SimulatorLife/AutoDev",
                            inputTokens: 12,
                            outputTokens: 3,
                            cacheReadInputTokens: 4,
                            firstOutputMs: null,
                            costUsd: 0.001,
                            compactionProvider: "claude"
                        }
                    ]
                };
            } else if (request.url === "/api/autodev/usage/goal") {
                body = {
                    schema: "autodev-openlit-goal-usage-v1",
                    status: "observed",
                    partial: true,
                    calls: 3,
                    diagnosticCalls: 1,
                    operationCalls: 1,
                    unclassifiedCalls: 1,
                    errors: 1
                };
            } else if (request.url === `/api/autodev/usage/span/${spanId}`) {
                body = {
                    schema: "autodev-openlit-trace-detail-v1",
                    traceId,
                    selectedSpanId: spanId,
                    spans: [
                        {
                            spanId,
                            parentSpanId: null,
                            spanName: "gen_ai.client_operation",
                            serviceName: "autodev-router",
                            timestamp: "2026-12-14T12:00:00.000Z",
                            durationNs: 1_000_000,
                            statusCode: "OK",
                            spanAttributes: { prompt: "must not leave the Data adapter" }
                        }
                    ],
                    partial: false
                };
            } else {
                response.writeHead(404);
                response.end();
                return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(body));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    });
    const { port } = server.address() as AddressInfo;
    const environment = {
        AUTODEV_OPENLIT_USAGE_TOKEN: "runtime-openlit-test-token",
        AUTODEV_OPENLIT_USAGE_URL: `http://127.0.0.1:${port}`
    } as NodeJS.ProcessEnv;
    const operation = createUsageOperationDefinition({ readRuntimeStatus, environment, now: () => Date.parse("2026-12-14T12:00:00.000Z") });

    const sessionOptions = usageOperationOptionsSchema.parse({
        scope: "session-spans",
        sessionId,
        range: "CUSTOM",
        startDate: "2026-12-01",
        endDate: "2026-12-14",
        limit: 100,
        offset: 12,
        sortDirection: "asc"
    });
    const sessionResponse = await operation.run({ options: sessionOptions });
    assert.equal(usageOperationResponseSchema.safeParse(sessionResponse).success, true);
    assert.equal(sessionResponse.scope, "session-spans");
    if (sessionResponse.scope !== "session-spans" || sessionResponse.result.kind !== "ok") {
        assert.fail("the canonical session-spans operation returns validated v5 data");
    }
    assert.deepEqual(
        {
            total: sessionResponse.result.data.total,
            limit: sessionResponse.result.data.limit,
            offset: sessionResponse.result.data.offset,
            sortDirection: sessionResponse.result.data.sortDirection,
            hasMore: sessionResponse.result.data.hasMore,
            spanCount: sessionResponse.result.data.spans.length
        },
        { total: 14, limit: 100, offset: 12, sortDirection: "asc", hasMore: true, spanCount: 1 }
    );

    const goalResponse = await operation.run({
        options: usageOperationOptionsSchema.parse({
            scope: "goal-usage",
            goalId,
            sessionId,
            range: "7D"
        })
    });
    assert.equal(usageOperationResponseSchema.safeParse(goalResponse).success, true);
    assert.equal(goalResponse.scope, "goal-usage");
    if (goalResponse.scope !== "goal-usage" || goalResponse.result.kind !== "ok") {
        assert.fail("the canonical goal-usage operation returns validated goal evidence");
    }
    assert.deepEqual(goalResponse.result.data, {
        status: "observed",
        partial: true,
        calls: 3,
        diagnosticCalls: 1,
        operationCalls: 1,
        unclassifiedCalls: 1,
        errors: 1
    });

    const traceResponse = await operation.run({
        options: usageOperationOptionsSchema.parse({ scope: "trace-detail", spanId })
    });
    assert.equal(usageOperationResponseSchema.safeParse(traceResponse).success, true);
    assert.equal(traceResponse.scope, "trace-detail");
    if (traceResponse.scope !== "trace-detail" || traceResponse.result.kind !== "ok") {
        assert.fail("the canonical trace-detail operation returns validated trace data");
    }
    assert.equal(traceResponse.result.data.selectedSpanId, spanId);
    assert.equal(traceResponse.result.data.spans.length, 1);
    assert.equal("spanAttributes" in traceResponse.result.data.spans[0]!, false);

    assert.deepEqual(
        captured.map(({ method, path }) => ({ method, path })),
        [
            { method: "POST", path: "/api/autodev/usage/session" },
            { method: "POST", path: "/api/autodev/usage/goal" },
            { method: "GET", path: `/api/autodev/usage/span/${spanId}` }
        ]
    );
    for (const request of captured) assert.equal(request.authorization, "Bearer runtime-openlit-test-token");
    assert.deepEqual(captured[0]?.body, {
        sessionId,
        range: "CUSTOM",
        customRange: { startDate: "2026-12-01", endDate: "2026-12-14" },
        limit: 100,
        offset: 12,
        sortDirection: "asc"
    });
    assert.deepEqual(captured[1]?.body, { goalId, sessionId, range: "7D" });
    assert.equal(captured[2]?.body, undefined);
    assert.doesNotMatch(JSON.stringify([sessionResponse, goalResponse, traceResponse]), /runtime-openlit-test-token/u);
});

test("get-usage cancels all three scoped OpenLIT reads with the caller signal", async (t) => {
    let requests = 0;
    const server = createServer(() => {
        requests += 1;
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    });
    const { port } = server.address() as AddressInfo;
    const operation = createUsageOperationDefinition({
        readRuntimeStatus,
        environment: {
            AUTODEV_OPENLIT_USAGE_TOKEN: "runtime-openlit-test-token",
            AUTODEV_OPENLIT_USAGE_URL: `http://127.0.0.1:${port}`
        } as NodeJS.ProcessEnv
    });
    const inputs = [
        { scope: "session-spans", sessionId: "local:usage-session" },
        { scope: "goal-usage", goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" },
        { scope: "trace-detail", spanId: "0123456789abcdef" }
    ] as const;
    for (const [index, input] of inputs.entries()) {
        const controller = new AbortController();
        const started = new Promise<void>((resolve) => server.once("request", () => resolve()));
        const result = operation.run({
            options: usageOperationOptionsSchema.parse(input),
            ...(index === 0
                ? { request: new Request("http://runtime.test/get-usage", { signal: controller.signal }) }
                : { mcp: { signal: controller.signal } })
        });
        await started;
        controller.abort(new DOMException("Cancelled by caller.", "AbortError"));
        await assert.rejects(result, (error: unknown) => error instanceof Error && error.name === "AbortError");
    }
    assert.equal(requests, 3, "each scoped read was cancelled after reaching the source");
});

test("UsageTelemetryReader deduplicates concurrent reads and caches success for five minutes", async () => {
    let now = 1000;
    let loads = 0;
    const gate = deferred<void>();
    const reader = new UsageTelemetryReader(
        async () => {
            loads += 1;
            if (loads === 1) await gate.promise;
            return successfulRead;
        },
        () => now
    );

    const first = reader.read(selection);
    const second = reader.read(selection);
    await Promise.resolve();
    assert.equal(loads, 1, "concurrent readers share one source query");

    gate.resolve();
    const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);
    assert.deepEqual(firstSnapshot, secondSnapshot);

    await reader.read(selection);
    assert.equal(loads, 1, "a successful query is served from the process reader cache");

    now += USAGE_TELEMETRY_TTL_MS;
    await reader.read(selection);
    assert.equal(loads, 2, "the successful cache entry expires at five minutes");
});

test("UsageTelemetryReader does not cache failed source reads", async () => {
    let loads = 0;
    const reader = new UsageTelemetryReader(async () => {
        loads += 1;
        return { kind: "unreachable" };
    });

    const first = await reader.read(selection);
    const second = await reader.read(selection);

    assert.deepEqual(first.result, { kind: "unreachable" });
    assert.deepEqual(second.result, { kind: "unreachable" });
    assert.equal(loads, 2, "failed reads are loaded again instead of being cached");
});

test("get-usage propagates Incur request cancellation to the shared telemetry read", async () => {
    let observedSignal: AbortSignal | undefined;
    const reader = new UsageTelemetryReader(
        (_selection, signal) =>
            new Promise((_resolve, reject) => {
                observedSignal = signal;
                signal.addEventListener("abort", () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")), {
                    once: true
                });
            })
    );
    const operation = createUsageOperationDefinition({ readRuntimeStatus, reader });
    const options = usageOperationOptionsSchema.parse({ scope: "dashboard-read" });
    const controller = new AbortController();
    const request = new Request("http://runtime.test/control/operations/get-usage", { signal: controller.signal });

    const result = operation.run({ options, request });
    await Promise.resolve();
    controller.abort();

    await assert.rejects(result, (error: unknown) => error instanceof Error && error.name === "AbortError");
    assert.ok(observedSignal?.aborted, "the handler forwards the Incur request signal to the source reader");
});
