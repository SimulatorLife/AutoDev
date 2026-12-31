/**
The Runtime's live projection: the endpoint's answers, the browser's read of
them, and the polling path that keeps them current.

These are the parts of the live path that are facts rather than
appearance: what the endpoint answers when the Runtime answers, when it
cannot answer, and when the credential is not configured at all; what the
browser makes of an answer it cannot read; and what the polling path does
with a read that fails -- it keeps the last thing that was true, and says
out loud that it is stale.
*/

import assert from "node:assert/strict";
import test, { mock } from "node:test";

import type {
    CommandSchedulerEvidence,
    ControlApiMcpRuntimeResponse,
    ControlApiRuntimeResponse,
    HostPressureSnapshot,
    UsageActiveSessions
} from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import * as liveProjectionRoute from "../app/api/runtime/live-projection/route.ts";
import {
    createLiveProjectionContract,
    liveProjectionReading,
    requestLiveRevalidation,
    startLivePoll
} from "../src/components/live-poll/live-poll.ts";
import { MCP_LIVE_PROJECTION_CONTRACT, mcpLiveProjectionFromRead } from "../src/components/mcp-live/mcp-live-projection.ts";
import { McpLiveProjectionProvider } from "../src/components/mcp-live/McpLiveProjectionProvider.ts";
import type { VisibilitySource } from "../src/components/navigation/visibility.ts";
import { readRuntimeLiveProjectionFromEndpoint } from "../src/components/runtime-live/runtime-live-client.ts";
import {
    RUNTIME_LIVE_PROJECTION_CONTRACT,
    RUNTIME_LIVE_PROJECTION_ENDPOINT,
    runtimeLiveCountState,
    type RuntimeLiveProjection,
    type RuntimeLiveProjectionReading,
    type RuntimeLiveProjectionResponse
} from "../src/components/runtime-live/runtime-live-projection.ts";
import { RuntimeLiveProjectionProvider } from "../src/components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { HostLoadSignals } from "../src/features/overview/HostLoadSignals.ts";
import { LiveAgentCount } from "../src/features/runtime-live/LiveAgentCount.ts";
import { LiveRuntimeHealthGrid } from "../src/features/runtime-live/LiveRuntimeValue.ts";

const RUNTIME_STATUS: ControlApiRuntimeResponse = {
    schema: "autodev-control-runtime-v3",
    routerInstanceId: "router-1",
    lifecycle: { state: "ready", draining: false, changedAt: "2026-02-01T00:00:00.000Z", activeResponseRequests: 0 },
    concurrency: { scope: "global", activeSessions: 2, activeSubagentThreads: 1, denials: 0, maxConcurrentThreadsPerSession: 4 },
    inFlightRequestCount: 3,
    liveAgents: {
        count: 2,
        byRole: { orchestrator: 1, subagent: 1 },
        byProvider: { openai: 2 },
        byModel: { "gpt-5": 2 },
        byWorkspace: { "owner/repository": 2 },
        byProviderRole: { openai: { orchestrator: 1, subagent: 1 } },
        byModelRole: { "gpt-5": { orchestrator: 1, subagent: 1 } },
        missingProvider: 0,
        missingModel: 0
    },
    liveSessions: null
};

const ACTIVE_SESSIONS: UsageActiveSessions = {
    schema: "autodev-usage-active-sessions-v4",
    lifecycle: "ready",
    lifecycleChangedAt: "2026-02-01T00:00:00.000Z",
    identifiedSessionCount: null,
    activeSubagentThreads: 1,
    inFlightRequests: 3,
    sessionIdentities: null,
    sessionIdentitiesPartial: null,
    unattributedLiveActivityCount: null
};

const OBSERVED_AT = "2026-02-01T00:00:00.000Z";

function projectionFixture(): RuntimeLiveProjection {
    return {
        schema: "autodev-console-runtime-live-projection-v1",
        observedAt: OBSERVED_AT,
        runtime: RUNTIME_STATUS,
        activeSessions: ACTIVE_SESSIONS
    };
}

function okResponse(): RuntimeLiveProjectionResponse {
    return { schema: "autodev-console-runtime-live-projection-v1", status: "ok", projection: projectionFixture() };
}

function unavailableResponse(message = "The Runtime could not be read."): RuntimeLiveProjectionResponse {
    return RUNTIME_LIVE_PROJECTION_CONTRACT.unavailableResponse("unavailable", "autodev_control_api_unreachable", message);
}

/**
The projection an answer carried, or a failure the test stops on.
*/
function expectOk(response: RuntimeLiveProjectionResponse): RuntimeLiveProjection {
    if (response.status !== "ok") {
        assert.fail(`the endpoint answered with "${response.status}" instead of a projection`);
    }
    return response.projection;
}

/**
Let the polling path's own promises settle.
*/
function flush(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

/**
A visibility source the test controls.

The rule the polling path follows is a rule about the operator's window,
and a rule that can only be proved in a browser is a rule that is never
proved.
*/
function fakeVisibility(isPageVisible: boolean): VisibilitySource & { readonly becomeVisible: () => void } {
    let listeners: (() => void)[] = [];
    return {
        isVisible: () => isPageVisible,
        onVisible: (listener: () => void) => {
            listeners.push(listener);
            return () => {
                listeners = listeners.filter((entry) => entry !== listener);
            };
        },
        becomeVisible: () => {
            isPageVisible = true;
            for (const listener of listeners) listener();
        }
    };
}

function fakeScheduler(): {
    readonly scheduler: Pick<typeof globalThis, "setInterval" | "clearInterval">;
    readonly tick: () => void;
} {
    let scheduled: (() => void) | null = null;
    return {
        scheduler: {
            setInterval: (callback: () => void) => {
                scheduled = callback;
                return "handle";
            },
            clearInterval: () => undefined
        } as unknown as Pick<typeof globalThis, "setInterval" | "clearInterval">,
        tick: () => {
            scheduled?.();
        }
    };
}

function startRuntimeLivePoll(options: {
    readonly read: (signal: AbortSignal) => Promise<RuntimeLiveProjectionResponse>;
    readonly onReading: (reading: RuntimeLiveProjectionReading) => void;
    readonly scheduler?: Pick<typeof globalThis, "setInterval" | "clearInterval">;
    readonly visibility?: VisibilitySource;
    readonly initial?: RuntimeLiveProjectionResponse;
    readonly revalidationTarget?: EventTarget;
}): () => void {
    return startLivePoll<RuntimeLiveProjectionResponse, RuntimeLiveProjectionReading>({
        ...options,
        reading: liveProjectionReading,
        failure: RUNTIME_LIVE_PROJECTION_CONTRACT.unavailableReading
    });
}

/**
Run a read against a Control API the test answers for.
*/
async function withControlApi<T>(
    respond: () => Response,
    run: () => Promise<T>,
    options: { readonly omitToken?: boolean } = {}
): Promise<{ readonly sent: string[]; readonly result: T }> {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousBaseUrl = process.env.AUTODEV_CONTROL_API_BASE_URL;
    if (options.omitToken === true) {
        delete process.env.AUTODEV_CONTROL_API_TOKEN;
    } else {
        process.env.AUTODEV_CONTROL_API_TOKEN = "t".repeat(64);
    }
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    const sent: string[] = [];
    const fetchMock = mock.method(globalThis, "fetch", (async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        sent.push(request.url);
        return respond();
    }) as typeof fetch);
    try {
        return { sent, result: await run() };
    } finally {
        fetchMock.mock.restore();
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousBaseUrl === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = previousBaseUrl;
    }
}

/**
The request the browser makes of the endpoint.
*/
function liveProjectionRequest(signal?: AbortSignal): Request {
    return new Request("http://console.test/api/runtime/live-projection", signal === undefined ? {} : { signal });
}

test("the live-projection endpoint answers with the Runtime's own projection, and reads nothing else", async () => {
    const readAt = Date.now();
    const run = await withControlApi(
        () => Response.json({ ok: true, data: RUNTIME_STATUS }),
        () => liveProjectionRoute.GET(liveProjectionRequest())
    );

    assert.equal(run.result.status, 200);
    assert.equal(run.result.headers.get("cache-control"), "no-store", "a live count that a cache served would be a count the Runtime has moved past");
    const body = (await run.result.json()) as RuntimeLiveProjectionResponse;
    const projection = expectOk(body);
    assert.equal(projection.runtime.schema, "autodev-control-runtime-v3", "the projection carries the Runtime's own validated answer");
    assert.equal(projection.runtime.liveAgents?.count, 2);
    assert.equal(projection.activeSessions.schema, "autodev-usage-active-sessions-v4");
    assert.equal(Number.isFinite(new Date(projection.observedAt).getTime()), true, "the projection says when the Console read the Runtime");
    assert.equal(
        new Date(projection.observedAt).getTime() >= readAt - 1000,
        true,
        "the observation moment is the read, not a moment invented earlier"
    );

    assert.equal(run.sent.length, 1, "the endpoint reads the Runtime once, and reads nothing else");
    assert.equal(run.sent[0], "http://127.0.0.1:4101/control/operations/get-runtime-status");
});

test("the live-projection endpoint reports an unconfigured credential without reading the Runtime", async () => {
    const run = await withControlApi(
        () => Response.json({ ok: true, data: RUNTIME_STATUS }),
        () => liveProjectionRoute.GET(liveProjectionRequest()),
        { omitToken: true }
    );

    assert.equal(run.result.status, 503);
    const body = (await run.result.json()) as RuntimeLiveProjectionResponse;
    assert.equal(body.status, "not-configured");
    assert.equal(run.sent.length, 0, "a missing credential is not a reason to call the Runtime");
});

test("the live-projection endpoint reports a Runtime it could not read as unavailable", async () => {
    const run = await withControlApi(
        () => Response.json({ error: "runtime is down" }, { status: 500 }),
        () => liveProjectionRoute.GET(liveProjectionRequest())
    );

    assert.equal(run.result.status, 502);
    const body = (await run.result.json()) as RuntimeLiveProjectionResponse;
    assert.equal(body.status, "unavailable");
    if (body.status !== "unavailable") assert.fail("the endpoint answered with an unexpected status");
    assert.equal(typeof body.code, "string");
    assert.equal(body.message.length > 0, true);
});

test("the endpoint carries the caller's cancellation into the Runtime read", async () => {
    const controller = new AbortController();
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousBaseUrl = process.env.AUTODEV_CONTROL_API_BASE_URL;
    process.env.AUTODEV_CONTROL_API_TOKEN = "t".repeat(64);
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    // A read that only ends when it is cancelled: the Runtime read carries the
    // caller's cancellation, so it is the caller's leaving that ends it.
    const fetchMock = mock.method(globalThis, "fetch", (async (_input: string | URL | Request, init?: RequestInit) => {
        const signal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
                reject(new DOMException("The request was cancelled.", "AbortError"));
            });
        });
    }) as typeof fetch);
    try {
        const pending = liveProjectionRoute.GET(liveProjectionRequest(controller.signal));
        await new Promise((resolve) => {
            setTimeout(resolve, 10);
        });
        controller.abort();
        const result = await pending;
        assert.equal(result.status, 502, "a cancelled read is an unavailable answer, not a live count");
    } finally {
        fetchMock.mock.restore();
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousBaseUrl === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = previousBaseUrl;
    }
});

test("the browser reads the projection from the Console's own endpoint, uncached and same-origin", async () => {
    const requests: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const response = await readRuntimeLiveProjectionFromEndpoint({
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
            requests.push({ url: String(input), init });
            return Response.json(okResponse());
        }) as typeof fetch
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, RUNTIME_LIVE_PROJECTION_ENDPOINT);
    assert.equal(requests[0]?.init?.cache, "no-store");
    assert.equal(requests[0]?.init?.credentials, "same-origin", "the endpoint is same-origin, so the browser carries the session it already has");
    assert.equal(expectOk(response).observedAt, OBSERVED_AT);
});

test("a body the Console cannot read is a failed read, not an empty observation", async () => {
    const unreadable = await readRuntimeLiveProjectionFromEndpoint({
        fetchImpl: (async () => new Response("not json", { status: 200 })) as typeof fetch
    });
    assert.equal(unreadable.status, "unavailable");
    if (unreadable.status !== "unavailable") assert.fail("an unreadable body was not a failed read");
    assert.equal(unreadable.code, "autodev_runtime_live_projection_unreadable_response");

    const unreachable = await readRuntimeLiveProjectionFromEndpoint({
        fetchImpl: (async () => {
            throw new Error("the endpoint could not be reached");
        }) as typeof fetch
    });
    assert.equal(unreachable.status, "unavailable");
    if (unreachable.status !== "unavailable") assert.fail("an unreachable endpoint was not a failed read");
    assert.equal(unreachable.code, "autodev_runtime_live_projection_read_failed");
});

test("the browser read cancels its request when its caller aborts it", async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    const read = readRuntimeLiveProjectionFromEndpoint({
        signal: controller.signal,
        fetchImpl: (async (...requestArguments: Parameters<typeof fetch>) => {
            requestSignal = requestArguments[1]?.signal ?? undefined;
            return new Promise<Response>((_resolve, reject) => {
                requestSignal?.addEventListener("abort", () => {
                    reject(new Error("The request was cancelled."));
                });
            });
        }) as typeof fetch
    });

    controller.abort();
    const response = await read;
    assert.equal(requestSignal?.aborted, true, "the request the browser made is cancelled too");
    assert.equal(response.status, "unavailable");
    if (response.status !== "unavailable") assert.fail("a cancelled read was not a failed read");
    assert.equal(response.code, "autodev_runtime_live_projection_read_cancelled");
});

test("a read that never answers says it timed out", async () => {
    const response = await readRuntimeLiveProjectionFromEndpoint({
        timeoutMs: 1,
        fetchImpl: (async (...requestArguments: Parameters<typeof fetch>) => {
            const signal = requestArguments[1]?.signal ?? undefined;
            return new Promise<Response>((_resolve, reject) => {
                signal?.addEventListener("abort", () => {
                    reject(new Error("The request was cancelled."));
                });
            });
        }) as typeof fetch
    });
    assert.equal(response.status, "unavailable");
    if (response.status !== "unavailable") assert.fail("a read that never answered was not a failed read");
    assert.equal(response.code, "autodev_runtime_live_projection_read_timed_out");
});

test("body-read timeout and cancellation keep their failure classification", async () => {
    const timeoutBody = Promise.withResolvers<void>();
    const timedOutRead = readRuntimeLiveProjectionFromEndpoint({
        timeoutMs: 1,
        fetchImpl: (async () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    pull() {
                        timeoutBody.resolve();
                        return new Promise<void>(() => {});
                    }
                }),
                { status: 200 }
            )) as typeof fetch
    });
    await timeoutBody.promise;
    const timedOut = await timedOutRead;
    assert.equal(timedOut.status, "unavailable");
    if (timedOut.status !== "unavailable") assert.fail("a timed-out body was not reported as unavailable");
    assert.equal(timedOut.code, "autodev_runtime_live_projection_read_timed_out");

    const controller = new AbortController();
    const cancelledBody = Promise.withResolvers<void>();
    const cancelledRead = readRuntimeLiveProjectionFromEndpoint({
        signal: controller.signal,
        fetchImpl: (async () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    pull() {
                        cancelledBody.resolve();
                        return new Promise<void>(() => {});
                    }
                }),
                { status: 200 }
            )) as typeof fetch
    });
    await cancelledBody.promise;
    controller.abort();
    const cancelled = await cancelledRead;
    assert.equal(cancelled.status, "unavailable");
    if (cancelled.status !== "unavailable") assert.fail("a cancelled body was not reported as unavailable");
    assert.equal(cancelled.code, "autodev_runtime_live_projection_read_cancelled");
});

test("the endpoint's answer is read, and an answer the Console does not recognise is not one", () => {
    assert.equal(RUNTIME_LIVE_PROJECTION_CONTRACT.parseResponse(okResponse())?.status, "ok");
    assert.equal(RUNTIME_LIVE_PROJECTION_CONTRACT.parseResponse(unavailableResponse())?.status, "unavailable");
    assert.equal(RUNTIME_LIVE_PROJECTION_CONTRACT.parseResponse(null), null);
    assert.equal(
        RUNTIME_LIVE_PROJECTION_CONTRACT.parseResponse({ schema: "some-other-schema", status: "ok" }),
        null,
        "another contract's answer is not this one's"
    );
    assert.equal(
        RUNTIME_LIVE_PROJECTION_CONTRACT.parseResponse({ schema: "autodev-console-runtime-live-projection-v1", status: "something-else" }),
        null
    );
    assert.equal(
        RUNTIME_LIVE_PROJECTION_CONTRACT.parseResponse({ schema: "autodev-console-runtime-live-projection-v1", status: "ok" }),
        null,
        "an answer with no projection is not an observation"
    );
    assert.equal(
        RUNTIME_LIVE_PROJECTION_CONTRACT.parseResponse({
            schema: "autodev-console-runtime-live-projection-v1",
            status: "ok",
            projection: { ...projectionFixture(), runtime: {} }
        }),
        null,
        "a projection the Console cannot read is not an observation"
    );
});

test("Runtime and MCP projections share envelope handling and retain source-specific validation", () => {
    const contract = createLiveProjectionContract({
        schema: "autodev-console-test-live-v1",
        isProjection: (value): value is { readonly count: number } => {
            if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
            return "count" in value && typeof value.count === "number";
        },
        readFailureCode: "autodev_test_live_read_failed",
        readFailureMessage: "The live projection could not be read."
    });
    const projection = { count: 3 };
    const observed = contract.observedResponse(projection);
    assert.deepEqual(contract.parseResponse(observed), observed);

    const notConfigured = contract.unavailableResponse("not-configured", "missing_credentials", "Configure the credential.");
    assert.deepEqual(contract.parseResponse(notConfigured), notConfigured);
    assert.equal(
        contract.parseResponse({
            schema: "autodev-console-test-live-v1",
            status: "ok",
            projection: { count: "three" }
        }),
        null
    );
    assert.equal(
        contract.parseResponse({
            schema: "autodev-console-test-live-v1",
            status: "unavailable",
            code: "missing_message"
        }),
        null
    );

    assert.deepEqual(contract.unavailableReading(new Error("The source is offline."), observed), {
        status: "stale",
        projection,
        code: "autodev_test_live_read_failed",
        message: "The source is offline."
    });
    assert.deepEqual(contract.unavailableReading("unknown error", undefined), {
        status: "unavailable",
        code: "autodev_test_live_read_failed",
        message: "The live projection could not be read."
    });

    const mcpProjection = { schema: "autodev-console-mcp-live-projection-v1", observedAt: "2026-12-21T00:00:00.000Z", runtime: {} } as const;
    assert.equal(
        MCP_LIVE_PROJECTION_CONTRACT.parseResponse({ schema: "autodev-console-mcp-live-projection-v1", status: "ok", projection: mcpProjection })
            ?.status,
        "ok"
    );
    assert.equal(
        MCP_LIVE_PROJECTION_CONTRACT.parseResponse({
            schema: "autodev-console-mcp-live-projection-v1",
            status: "ok",
            projection: { ...mcpProjection, runtime: null }
        }),
        null,
        "the shared envelope still applies the MCP-specific payload validator"
    );
});

test("the live projection is read on the Console's live-count cadence", () => {
    let interval: number | null = null;
    const scheduler = {
        setInterval: (callback: () => void, delay: number) => {
            interval = delay;
            return "handle";
        },
        clearInterval: () => undefined
    } as unknown as Pick<typeof globalThis, "setInterval" | "clearInterval">;

    const cleanup = startRuntimeLivePoll({
        read: async () => okResponse(),
        onReading: () => undefined,
        scheduler,
        visibility: fakeVisibility(true)
    });

    assert.equal(interval, 5000, "the shared live poller reads the Runtime every five seconds");
    cleanup();
});

test("the live projection is not read while the operator is not looking at the page", () => {
    const { scheduler, tick } = fakeScheduler();
    const visibility = fakeVisibility(false);
    let reads = 0;

    const cleanup = startRuntimeLivePoll({
        read: async () => {
            reads += 1;
            return okResponse();
        },
        onReading: () => undefined,
        scheduler,
        visibility
    });

    tick();
    assert.equal(reads, 0, "a hidden page reads nothing: nobody is looking at the counts it would read");

    visibility.becomeVisible();
    assert.equal(reads, 1, "the counts the operator comes back to are as old as the moment they left, so the page reads as soon as it is shown");

    cleanup();
});

test("two reads of the live projection never overlap", async () => {
    const { scheduler, tick } = fakeScheduler();
    let reads = 0;
    let settle: (() => void) | undefined;

    const cleanup = startRuntimeLivePoll({
        read: () => {
            reads += 1;
            return new Promise<RuntimeLiveProjectionResponse>((resolve) => {
                settle = () => {
                    resolve(okResponse());
                };
            });
        },
        onReading: () => undefined,
        scheduler,
        visibility: fakeVisibility(true)
    });

    assert.equal(reads, 1, "the page reads the projection as soon as it is shown");
    tick();
    assert.equal(reads, 1, "a tick that lands while the last read is outstanding is dropped rather than queued");

    settle?.();
    await flush();
    tick();
    assert.equal(reads, 2, "the next tick reads again once the last read has answered");

    cleanup();
});

test("a mutation revalidation runs once after an in-flight read settles", async () => {
    const { scheduler, tick } = fakeScheduler();
    const target = new EventTarget();
    let reads = 0;
    let inFlight = 0;
    let maximumInFlight = 0;
    let settleFirst: (() => void) | undefined;

    const cleanup = startRuntimeLivePoll({
        read: async () => {
            reads += 1;
            inFlight += 1;
            maximumInFlight = Math.max(maximumInFlight, inFlight);
            if (reads === 1) {
                return new Promise<RuntimeLiveProjectionResponse>((resolve) => {
                    settleFirst = () => {
                        inFlight -= 1;
                        resolve(okResponse());
                    };
                });
            }
            await Promise.resolve();
            inFlight -= 1;
            return okResponse();
        },
        onReading: () => undefined,
        scheduler,
        visibility: fakeVisibility(true),
        revalidationTarget: target
    });

    assert.equal(reads, 1, "the page reads immediately");
    tick();
    requestLiveRevalidation(target);
    requestLiveRevalidation(target);
    assert.equal(reads, 1, "timer ticks are dropped and mutations wait behind the current read");

    settleFirst?.();
    await flush();
    assert.equal(reads, 2, "multiple mutations during one read produce one immediate follow-up read");
    assert.equal(maximumInFlight, 1, "the follow-up never overlaps its predecessor");

    cleanup();
});

test("stopping the poll aborts the read in flight and publishes nothing after it", async () => {
    const { scheduler } = fakeScheduler();
    const readings: RuntimeLiveProjectionReading[] = [];
    let inFlight: AbortSignal | undefined;
    let settle: (() => void) | undefined;

    const cleanup = startRuntimeLivePoll({
        read: (signal) => {
            inFlight = signal;
            return new Promise<RuntimeLiveProjectionResponse>((resolve) => {
                settle = () => {
                    resolve(okResponse());
                };
            });
        },
        onReading: (reading) => {
            readings.push(reading);
        },
        scheduler,
        visibility: fakeVisibility(true)
    });

    await flush();
    assert.equal(readings.length, 0, "the read has not answered yet");
    assert.equal(inFlight?.aborted, false, "the poll's own read is live while the poll is");

    cleanup();
    assert.equal(inFlight?.aborted, true, "a surface that is left behind does not leave its request running beside the next one");

    settle?.();
    await flush();
    assert.equal(readings.length, 0, "a read that answers after the poll stopped publishes nothing");
});

test("a failed read keeps the last thing that was true, and says it is stale", async () => {
    const { scheduler, tick } = fakeScheduler();
    const readings: RuntimeLiveProjectionReading[] = [];
    const answers: RuntimeLiveProjectionResponse[] = [okResponse(), unavailableResponse("The Runtime did not answer.")];
    let index = 0;

    const cleanup = startRuntimeLivePoll({
        read: async () => answers[index++] ?? unavailableResponse(),
        onReading: (reading) => {
            readings.push(reading);
        },
        scheduler,
        visibility: fakeVisibility(true)
    });

    await flush();
    tick();
    await flush();

    assert.equal(readings.length, 2);
    assert.equal(readings[0]?.status, "observed");
    const stale = readings[1];
    assert.equal(stale?.status, "stale", "a retained value is never presented as a current one");
    if (stale?.status !== "stale") assert.fail("the failed read did not produce a stale reading");
    assert.equal(stale.projection.observedAt, OBSERVED_AT, "the retained projection is the last thing that was true");
    assert.equal(stale.message, "The Runtime did not answer.");

    cleanup();
});

test("the first failed read retains the server-seeded projection as stale", async () => {
    const { scheduler } = fakeScheduler();
    const readings: RuntimeLiveProjectionReading[] = [];

    const cleanup = startRuntimeLivePoll({
        initial: okResponse(),
        read: async () => {
            throw new Error("the endpoint could not be reached");
        },
        onReading: (reading) => {
            readings.push(reading);
        },
        scheduler,
        visibility: fakeVisibility(true)
    });

    await flush();
    assert.equal(readings.length, 1);
    const stale = readings[0];
    assert.equal(stale?.status, "stale", "a failed first poll must not make the server-rendered value look current");
    if (stale?.status !== "stale") assert.fail("the seeded projection was not retained");
    assert.equal(stale.projection.observedAt, OBSERVED_AT);

    cleanup();
});

test("a failed read with nothing to keep is unavailable, not an observation", async () => {
    const { scheduler } = fakeScheduler();
    const readings: RuntimeLiveProjectionReading[] = [];

    const cleanup = startRuntimeLivePoll({
        read: async () => {
            throw new Error("the endpoint could not be reached");
        },
        onReading: (reading) => {
            readings.push(reading);
        },
        scheduler,
        visibility: fakeVisibility(true)
    });

    await flush();
    assert.equal(readings.length, 1);
    assert.equal(readings[0]?.status, "unavailable", "there is nothing to keep, so there is nothing to show as a measurement");

    cleanup();
});

test("a live count shows a retained value as stale, never as current", () => {
    const stale: RuntimeLiveProjectionReading = {
        status: "stale",
        projection: projectionFixture(),
        code: "autodev_control_api_unreachable",
        message: "The Runtime did not answer."
    };
    assert.equal(runtimeLiveCountState(stale, RUNTIME_STATUS.liveAgents), "stale");

    const markup = renderToStaticMarkup(
        React.createElement(
            RuntimeLiveProjectionProvider,
            { initialReading: stale },
            React.createElement(LiveAgentCount, { dimension: "byRole", countKey: "orchestrator" })
        )
    );
    assert.match(markup, /data-live-count-state="stale"/u);
    assert.match(markup, /Stale: The Runtime did not answer\./u, "the retained number says that it is retained");
    assert.match(markup, />1</u, "the last thing that was true stays on screen");
});

test("a server-rendered count is stale once the browser's own read fails", () => {
    const unavailable: RuntimeLiveProjectionReading = { status: "unavailable", code: "unreachable", message: "The Runtime did not answer." };
    const markup = renderToStaticMarkup(
        React.createElement(
            RuntimeLiveProjectionProvider,
            { initialReading: unavailable },
            React.createElement(LiveAgentCount, {
                dimension: "byRole",
                countKey: "orchestrator",
                initialLiveAgents: RUNTIME_STATUS.liveAgents
            })
        )
    );
    assert.match(markup, /data-live-count-state="stale"/u);
    assert.match(markup, /Stale: The Runtime did not answer\./u);
    assert.match(markup, />1</u);
    assert.equal(runtimeLiveCountState(unavailable, null), "unobserved");
    assert.equal(runtimeLiveCountState({ status: "pending" }, RUNTIME_STATUS.liveAgents), "observed");
});

test("an observed live count says it is observed", () => {
    const markup = renderToStaticMarkup(
        React.createElement(
            RuntimeLiveProjectionProvider,
            { initial: projectionFixture() },
            React.createElement(LiveAgentCount, { dimension: "byRole", countKey: "orchestrator" })
        )
    );
    assert.match(markup, /data-live-count-state="observed"/u);
    assert.match(markup, />1</u);
});

test("a count with no live-agent source says it is unobserved", () => {
    const markup = renderToStaticMarkup(
        React.createElement(
            RuntimeLiveProjectionProvider,
            { initial: { ...projectionFixture(), runtime: { ...RUNTIME_STATUS, liveAgents: null } } },
            React.createElement(LiveAgentCount, { dimension: "byRole", countKey: "orchestrator" })
        )
    );
    assert.match(markup, /data-live-count-state="unobserved"/u);
    assert.equal(runtimeLiveCountState(null, null), "unobserved");
    assert.equal(runtimeLiveCountState(null, RUNTIME_STATUS.liveAgents), "observed", "the value the server rendered is an observation too");
});

test("a new router generation replaces every runtime fact on the page together", () => {
    const previous = {
        ...RUNTIME_STATUS,
        routerInstanceId: "generation-old",
        concurrency: { ...RUNTIME_STATUS.concurrency, denials: 7, lastDenial: { reason: "old_denial", timestamp: "2026-12-14T10:00:00.000Z" } }
    };
    const render = (runtime: typeof RUNTIME_STATUS | undefined, initialRuntime: typeof RUNTIME_STATUS | undefined): string =>
        renderToStaticMarkup(
            React.createElement(
                RuntimeLiveProjectionProvider,
                { initial: runtime && { ...projectionFixture(), runtime } },
                React.createElement(LiveRuntimeHealthGrid, { initialRuntime }, "limit control")
            )
        );
    const next = {
        ...RUNTIME_STATUS,
        routerInstanceId: "generation-new",
        lifecycle: { ...RUNTIME_STATUS.lifecycle, state: "draining" as const, draining: true, changedAt: "2026-12-14T11:00:00.000Z" },
        concurrency: { ...RUNTIME_STATUS.concurrency, denials: 0, lastDenial: null }
    };
    const rolled = render(next, previous);
    assert.match(rolled, /generation-new/u);
    assert.match(rolled, />Draining</u);
    assert.match(rolled, /dateTime="2026-12-14T11:00:00\.000Z"/u);
    assert.match(rolled, />None</u);
    assert.match(rolled, /limit control/u);
    assert.doesNotMatch(rolled, /generation-old|old_denial/u);

    // Until the poll answers, the server's reading is shown whole.
    const pending = render(undefined, previous);
    assert.match(pending, /generation-old/u);
    assert.match(pending, /old_denial · <time dateTime="2026-12-14T10:00:00\.000Z"/u);

    // A Runtime nobody read is neither ready nor idle.
    const unread = render(undefined, undefined);
    assert.doesNotMatch(unread, /Ready|Draining|>None<|>0</u);
    assert.match(unread, /Unknown/u);
});

test("startLivePoll supports reading-dependent backoff and terminal stop while preserving manual revalidation", async () => {
    const visibility = fakeVisibility(true);
    const target = new EventTarget();
    const scheduledDelays: number[] = [];
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    let reads = 0;

    const cleanup = startLivePoll<number, { readonly status: "observed"; readonly count: number }>({
        read: async () => {
            reads += 1;
            return reads;
        },
        reading: (count) => ({ status: "observed", count }),
        failure: () => ({ status: "observed", count: 0 }),
        onReading: () => undefined,
        visibility,
        revalidationTarget: target,
        nextDelayMs: (reading, previousDelayMs) => (reading.count >= 3 ? null : previousDelayMs === null ? 1500 : previousDelayMs * 2),
        timeoutScheduler: {
            setTimeout: ((callback: () => void, delay = 0) => {
                const id = nextTimerId++;
                scheduledDelays.push(delay);
                timers.set(id, callback);
                return id as unknown as ReturnType<typeof setTimeout>;
            }) as typeof globalThis.setTimeout,
            clearTimeout: ((id: ReturnType<typeof setTimeout>) => {
                timers.delete(id as unknown as number);
            }) as typeof globalThis.clearTimeout
        }
    });

    const firePending = (): void => {
        const callbacks = Array.from(timers.values());
        timers.clear();
        for (const callback of callbacks) callback();
    };

    await flush();
    assert.equal(reads, 1);
    assert.deepEqual(scheduledDelays, [1500]);

    firePending();
    await flush();
    assert.equal(reads, 2);
    assert.deepEqual(scheduledDelays, [1500, 3000]);

    firePending();
    await flush();
    assert.equal(reads, 3);
    assert.equal(timers.size, 0, "returning null from nextDelayMs stops further scheduled reads");

    requestLiveRevalidation(target);
    await flush();
    assert.equal(reads, 4, "manual revalidation still triggers an immediate read after terminal stop");

    cleanup();
});

const UNKNOWN = { status: "unknown" } as const;
const UNSUPPORTED = { status: "unsupported" } as const;
const observed = (value: number) => ({ status: "observed", value }) as const;
const GB = 1024 ** 3;

const MAC_LOAD: HostPressureSnapshot = {
    platform: "darwin",
    cpuBusyFraction: observed(0.934),
    memoryAvailableBytes: UNSUPPORTED,
    memoryFreeBytes: observed(181 * 1024 ** 2),
    memoryCompressedBytes: observed(4.5 * GB),
    swapInPagesPerSecond: observed(5000),
    swapOutPagesPerSecond: UNKNOWN,
    swapInBytesPerSecond: observed(80 * 1024 ** 2),
    swapOutBytesPerSecond: UNKNOWN,
    cpuStallFraction: UNSUPPORTED,
    memoryStallFraction: UNSUPPORTED,
    memoryFullStallFraction: UNSUPPORTED
};

const GATEWAY_OBSERVATION: ControlApiMcpRuntimeResponse = {
    schema: "autodev-control-mcp-runtime-v4",
    source: "gateway",
    publishedAt: "2026-12-31T00:00:00.000Z",
    inFlight: null,
    nativeTasks: null,
    nativeTaskScopes: null,
    observedServers: 0,
    health: null,
    servers: []
};

function hostLoadText(snapshot?: HostPressureSnapshot, commandScheduler?: CommandSchedulerEvidence): string {
    const runtime: ControlApiRuntimeResponse = snapshot
        ? {
              ...RUNTIME_STATUS,
              hostPressure: {
                  scope: "host",
                  publisherInstanceId: "ingress",
                  sequence: 2,
                  observedAt: "2026-12-31T00:00:00.000Z",
                  sampleDurationMs: 5,
                  snapshot
              }
          }
        : RUNTIME_STATUS;
    const initial = { ...projectionFixture(), runtime };
    const mcpInitial = commandScheduler
        ? mcpLiveProjectionFromRead({
              observedAt: "2026-12-31T00:00:00.000Z",
              runtime: { ...GATEWAY_OBSERVATION, commandScheduler }
          })
        : undefined;
    const panel = React.createElement(McpLiveProjectionProvider, { initial: mcpInitial }, React.createElement(HostLoadSignals));
    return renderToStaticMarkup(React.createElement(RuntimeLiveProjectionProvider, { initial }, panel))
        .replaceAll(/<[^>]+>/gu, "|")
        .replaceAll(/\|+/gu, "|");
}

test("the host panel shows what the platform measures, and never a zero for what it did not observe", () => {
    const mac = hostLoadText(MAC_LOAD);
    assert.match(mac, /CPU in use\|93%\|Free memory\|181 MB\|Compressed memory\|4\.5 GB\|Read from swap\|80 MB\/s\|Written to swap\|/u);
    assert.doesNotMatch(mac, /Written to swap\|0|Available memory|Time waiting/u);
    assert.match(mac, /every program on this computer/u);

    const linux = hostLoadText({
        ...MAC_LOAD,
        platform: "linux",
        memoryAvailableBytes: observed(2 * GB),
        memoryFreeBytes: UNSUPPORTED,
        memoryCompressedBytes: UNSUPPORTED,
        swapInBytesPerSecond: UNKNOWN,
        memoryStallFraction: observed(0.25)
    });
    assert.match(linux, /Available memory\|2\.0 GB\|Read from swap\|5,000 pages\/s\|/u);
    assert.match(linux, /Time waiting for memory\|25%/u);
    assert.doesNotMatch(linux, /Free memory|Compressed memory/u);

    for (const text of [hostLoadText(), hostLoadText({ ...MAC_LOAD, platform: "unsupported" })]) {
        assert.match(text, /^\|This computer&#x27;s load is not available\.\|AutoDev commands running\|/u);
    }
});

test("the host panel counts the commands AutoDev is running, and never a zero it did not observe", () => {
    const scheduler = {
        activeExecutions: 3,
        activeSubscribers: 4,
        queuedRequests: 0,
        quarantinedWorkspaces: 0,
        executionStarts: 9,
        joinedRequests: 1
    };
    assert.match(hostLoadText(MAC_LOAD, scheduler), /AutoDev commands running\|3\|AutoDev commands waiting\|0\|/u);
    // The gateway answers for its own commands when the host's load is missing.
    assert.match(hostLoadText(undefined, scheduler), /AutoDev commands running\|3\|/u);
    assert.doesNotMatch(hostLoadText(MAC_LOAD), /AutoDev commands (?:running|waiting)\|0/u);
});
