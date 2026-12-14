import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import test from "node:test";

import { CONTROL_API_OPERATIONS_PATH, CONTROL_API_PROVIDERS_OPERATION_NAME } from "@simulatorlife/autodev-core";

import {
    defaultPlaytestingRepositoryReadiness,
    didHandlePlaytestingControlApiRequest,
    startDefaultPlaytestingRepositoryWarmup
} from "../src/control-api/playtesting.ts";
import { warmupDefaultPlaytestingRepository } from "../src/control-api/request-handler.ts";
import { startRouterServer } from "../src/router/server-api.ts";
import { makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";

test("GET-only Playtesting routes drain rejected request bodies", async () => {
    for (const pathname of ["/control/playtesting/episodes/episode-1/media/frame-1"]) {
        const url = `${pathname}?workspaceId=fixture%2Fgame`;
        const incoming = makeRequest("POST", url, { ignored: "body" });
        const drained = once(incoming, "end");
        const response = responseRecorder();
        await didHandlePlaytestingControlApiRequest(incoming, response, pathname, {
            actor: "warmup-viewer",
            role: "viewer"
        });
        await drained;
        assert.equal(response.statusCode, 405);
        assert.equal(response.headers.allow, "GET");
    }
});

test("router startup warms the shared Playtesting schema without blocking other routes", { timeout: 10_000 }, async (t) => {
    const environment = {
        CLICKHOUSE_URL: process.env.CLICKHOUSE_URL,
        AUTODEV_CONTROL_API_TOKEN: process.env.AUTODEV_CONTROL_API_TOKEN,
        AUTODEV_CONTROL_VIEWERS: process.env.AUTODEV_CONTROL_VIEWERS,
        AUTODEV_CONTROL_OPERATORS: process.env.AUTODEV_CONTROL_OPERATORS,
        AUTODEV_CONTROL_API_LISTEN_HOST: process.env.AUTODEV_CONTROL_API_LISTEN_HOST,
        AUTODEV_CONTROL_API_LISTEN_PORT: process.env.AUTODEV_CONTROL_API_LISTEN_PORT
    };
    const nativeFetch = fetch;
    const nativeStderrWrite = process.stderr.write;
    const stderrChunks: string[] = [];
    const clickhouseQueries: string[] = [];
    let isSchemaReleased = false;
    const { promise: schemaGate, resolve: releaseSchema } = Promise.withResolvers<void>();
    const { promise: firstQueryStarted, resolve: signalFirstQuery } = Promise.withResolvers<void>();
    let router: Server | undefined;

    process.env.CLICKHOUSE_URL = "http://clickhouse.test:8123";
    process.env.AUTODEV_CONTROL_API_TOKEN = "";
    process.env.AUTODEV_CONTROL_VIEWERS = "";
    process.env.AUTODEV_CONTROL_OPERATORS = "warmup-operator";
    delete process.env.AUTODEV_CONTROL_API_LISTEN_HOST;
    delete process.env.AUTODEV_CONTROL_API_LISTEN_PORT;
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
        if (url.hostname === "clickhouse.test") {
            const query = url.searchParams.get("query") ?? "";
            const schemaSucceeds = isSchemaReleased;
            clickhouseQueries.push(query);
            if (clickhouseQueries.length === 1) signalFirstQuery();
            if (!schemaSucceeds) {
                await schemaGate;
                throw new Error("sensitive ClickHouse response details");
            }
            return new Response(query.includes("count() AS total") ? '{"total":"0"}\n' : "", { status: 200 });
        }
        return nativeFetch(input, init);
    });
    process.stderr.write = ((chunk: string | Uint8Array) => {
        stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
    }) as typeof process.stderr.write;

    const readOptions = {
        readWorkspaceCatalog: () => ({
            status: "valid" as const,
            workspaces: [
                {
                    id: "fixture/game",
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null
                }
            ]
        })
    };

    try {
        router = startRouterServer({ port: 0, host: "127.0.0.1" });
        await once(router, "listening");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(clickhouseQueries.length, 0, "a Runtime without its Control API must not initialize Playtesting Data");
        const disabledRouter = router;
        const disabledRouterClosed = once(disabledRouter, "close");
        disabledRouter.close();
        await disabledRouterClosed;
        router = undefined;

        process.env.AUTODEV_CONTROL_API_TOKEN = "playtesting-warmup-control-token-0123456789";
        process.env.AUTODEV_CONTROL_VIEWERS = "warmup-viewer";
        process.env.AUTODEV_CONTROL_OPERATORS = "warmup-operator";
        router = startRouterServer({ port: 0, host: "127.0.0.1" });
        await once(router, "listening");
        await firstQueryStarted;

        const startupInitialization = warmupDefaultPlaytestingRepository();
        assert.strictEqual(
            warmupDefaultPlaytestingRepository(),
            startupInitialization,
            "startup and later callers must observe the same in-flight initialization"
        );
        const startupDdlCount = clickhouseQueries.length;
        assert.ok(startupDdlCount > 0, "router startup must begin schema DDL");

        const routerAddress = router.address();
        assert.ok(routerAddress && typeof routerAddress === "object");
        const providersOperationUrl = `http://127.0.0.1:${routerAddress.port}${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`;
        const readinessProbeResponse = await nativeFetch(
            `http://127.0.0.1:${routerAddress.port}/control/operations/playtesting/readDataReadiness?workspaceId=${encodeURIComponent("autodev-dev-probe/not-configured")}`,
            {
                headers: {
                    authorization: "Bearer playtesting-warmup-control-token-0123456789",
                    "x-autodev-actor": "warmup-viewer"
                }
            }
        );
        assert.equal(readinessProbeResponse.status, 404);
        const readinessProbeBody = (await readinessProbeResponse.json()) as {
            ok: boolean;
            error: { code: string };
        };
        assert.equal(readinessProbeBody.ok, false);
        assert.equal(readinessProbeBody.error.code, "autodev_control_playtesting_workspace_not_found");

        const providersResponse = await nativeFetch(providersOperationUrl, {
            headers: {
                authorization: "Bearer playtesting-warmup-control-token-0123456789",
                "x-autodev-actor": "warmup-viewer"
            }
        });
        assert.equal(providersResponse.status, 500, await providersResponse.clone().text());
        const providersEnvelope = (await providersResponse.json()) as {
            ok: boolean;
            error: { code: string; message: string };
        };
        assert.equal(providersEnvelope.ok, false);
        assert.equal(providersEnvelope.error.code, "autodev_operation_failed");
        assert.match(providersEnvelope.error.message, /Could not reach the XACPX Router socket/u);

        assert.equal(defaultPlaytestingRepositoryReadiness(), "initializing");

        const pendingReadResponse = responseRecorder();
        await didHandlePlaytestingControlApiRequest(
            makeRequest("GET", "/control/playtesting/episodes/episode-1/media/frame-1?workspaceId=fixture%2Fgame"),
            pendingReadResponse,
            "/control/playtesting/episodes/episode-1/media/frame-1",
            { actor: "warmup-viewer", role: "viewer" },
            readOptions
        );
        assert.equal(pendingReadResponse.statusCode, 503);
        assert.equal((responseBody(pendingReadResponse)?.error as { code: string }).code, "autodev_control_playtesting_source_initializing");
        assert.equal(pendingReadResponse.headers["retry-after"], "1");
        assert.equal(clickhouseQueries.length, startupDdlCount, "the pending-read response must not start duplicate schema work");

        isSchemaReleased = true;
        releaseSchema();
        try {
            await startupInitialization;
        } catch {
            // The warm-up query fails on purpose; the status remains retryable.
        }

        assert.equal(defaultPlaytestingRepositoryReadiness(), "unavailable");

        const failedAttemptQueryCount = clickhouseQueries.length;
        startDefaultPlaytestingRepositoryWarmup();
        assert.equal(defaultPlaytestingRepositoryReadiness(), "initializing");
        await warmupDefaultPlaytestingRepository();
        assert.ok(clickhouseQueries.length > failedAttemptQueryCount, "an explicit operator retry must repeat Data's schema initialization");
        assert.equal(clickhouseQueries[failedAttemptQueryCount], clickhouseQueries[0], "the retry must repeat Data's schema initialization");

        assert.equal(defaultPlaytestingRepositoryReadiness(), "ready");
        const retryReadResponse = responseRecorder();
        await didHandlePlaytestingControlApiRequest(
            makeRequest("GET", "/control/playtesting/episodes/episode-1/media/frame-1?workspaceId=fixture%2Fgame"),
            retryReadResponse,
            "/control/playtesting/episodes/episode-1/media/frame-1",
            { actor: "warmup-viewer", role: "viewer" },
            readOptions
        );
        assert.equal(retryReadResponse.statusCode, 404);
        assert.equal((responseBody(retryReadResponse)?.error as { code: string }).code, "autodev_control_playtesting_frame_not_found");

        const providersAfterFailure = await nativeFetch(providersOperationUrl, {
            headers: {
                authorization: "Bearer playtesting-warmup-control-token-0123456789",
                "x-autodev-actor": "warmup-viewer"
            }
        });
        assert.equal(providersAfterFailure.status, 500);

        await new Promise<void>((resolve) => setImmediate(resolve));
        const startupLog = stderrChunks.join("");
        assert.match(startupLog, /Playtesting schema startup warmup failed/u);
        assert.doesNotMatch(startupLog, /sensitive ClickHouse response details/u);
    } finally {
        if (!isSchemaReleased) releaseSchema();
        if (router?.listening) {
            const closed = once(router, "close");
            router.close();
            await closed;
        }
        process.stderr.write = nativeStderrWrite;
        for (const [key, value] of Object.entries(environment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});
