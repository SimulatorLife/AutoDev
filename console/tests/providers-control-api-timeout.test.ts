import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { PROVIDERS_CONTROL_API_TIMEOUT_MS, readProvidersSurface } from "../app/providers/providers-reads.ts";

const CONFIG = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "test-control-token"
};

/**
A Control API that accepts the request and answers it after `delayMs`.

The shape is the one the live Control API produced under load: the service
is there, it is holding the connection open, and it answers -- just not
inside the Console's generic deadline.
*/
function answerAfter(delayMs: number): typeof globalThis.fetch {
    return ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
            const signal = init?.signal;
            const timer = setTimeout(() => {
                signal?.removeEventListener("abort", abort);
                resolve(Response.json({ schema: "autodev-control-providers-v5" }));
            }, delayMs);
            const abort = () => {
                clearTimeout(timer);
                reject(new DOMException("Request aborted", "AbortError"));
            };
            signal?.addEventListener("abort", abort, { once: true });
        })) as typeof globalThis.fetch;
}

test("the Providers surfaces read the Control API on a budget that fits their fan-out", { timeout: 30_000 }, async () => {
    // Six seconds is past the generic 5-second Control API deadline and well
    // inside the Providers budget. Measured against the live Control API on a
    // loaded host, the Providers fan-out drains in 2.6-7.2 seconds, so the
    // generic deadline expired against a service that was answering every
    // request and the Console reported that as a Control API failure.
    const reads = await readProvidersSurface(CONFIG, {
        maxRetries: 0,
        fetchImpl: answerAfter(6000),
        includeModels: true,
        includeProviderVersions: true
    });

    // The response stub deliberately supplies only a schema marker. Reaching
    // contract validation proves that the transport completed without hitting
    // the generic deadline; this test does not exercise response schemas.
    for (const [label, result] of Object.entries(reads)) {
        assert.equal(
            result?.kind,
            "invalid-response",
            `a Providers read that answers after the generic Control API deadline must reach response validation rather than time out (${label}): ` +
                JSON.stringify(result)
        );
    }
});

test("the Providers budget is the surface's, and a caller may still state its own", () => {
    assert.equal(PROVIDERS_CONTROL_API_TIMEOUT_MS, 20_000);
    assert.ok(PROVIDERS_CONTROL_API_TIMEOUT_MS > 5000, "the Providers budget must outlast the generic Control API deadline");
});

test("a Providers read that outlasts even the Providers budget is still a deadline, not a hang", { timeout: 30_000 }, async () => {
    // The budget is a deadline, not a promise to wait forever: a Control API
    // that never answers still ends the read, and still says that the
    // deadline was what ended it.
    const reads = await readProvidersSurface(CONFIG, {
        maxRetries: 0,
        timeoutMs: 200,
        fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal;
                if (!signal) return;
                const abortError = new DOMException("This operation was aborted", "AbortError");
                signal.addEventListener("abort", () => reject(abortError), {
                    once: true
                });
            })) as typeof globalThis.fetch
    });

    const providers = reads.providers;
    assert.equal(providers.kind, "unreachable");
    assert.equal(
        providers.kind === "unreachable" ? providers.timedOut : undefined,
        true,
        "and it names the deadline rather than the service being down"
    );
});

interface BoundedMockServer {
    readonly baseUrl: string;
    totalRequests: number;
    peakActive: number;
    resetCounters: () => void;
    close: () => Promise<void>;
}

/**
A mocked loopback Control API server with a fixed concurrency cap and
per-request latency so two uncoalesced 5-operation surface reads queue into
two waves while a coalesced pair completes in one.
*/
async function startBoundedMockServer(maxConcurrent: number, latencyMs: number): Promise<BoundedMockServer> {
    let active = 0;
    const queue: Array<() => void> = [];
    const state: { totalRequests: number; peakActive: number } = {
        totalRequests: 0,
        peakActive: 0
    };
    const drain = (): void => {
        if (active >= maxConcurrent) return;
        const next = queue.shift();
        next?.();
    };
    const server = createServer((_request, response) => {
        state.totalRequests += 1;
        const handle = (): void => {
            active += 1;
            state.peakActive = Math.max(state.peakActive, active);
            setTimeout(() => {
                active -= 1;
                response.writeHead(200, { "content-type": "application/json" });
                response.end(JSON.stringify({ schema: "autodev-control-providers-v5" }));
                drain();
            }, latencyMs);
        };
        if (active < maxConcurrent) {
            handle();
        } else {
            queue.push(handle);
        }
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    return {
        baseUrl: `http://127.0.0.1:${address.port}`,
        get totalRequests(): number {
            return state.totalRequests;
        },
        set totalRequests(value: number) {
            state.totalRequests = value;
        },
        get peakActive(): number {
            return state.peakActive;
        },
        set peakActive(value: number) {
            state.peakActive = value;
        },
        resetCounters: (): void => {
            state.totalRequests = 0;
            state.peakActive = 0;
        },
        close: async (): Promise<void> => {
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) => {
                server.close((error) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        }
    };
}

test("concurrent identical Providers surface reads coalesce in flight and never retain settled results", async (context) => {
    const server = await startBoundedMockServer(5, 80);
    const config = { baseUrl: server.baseUrl, serviceToken: CONFIG.serviceToken };
    try {
        const startedAt = performance.now();
        const [first, second] = await Promise.all([
            readProvidersSurface(config, {
                maxRetries: 0,
                includeModels: true,
                includeProviderVersions: true
            }),
            readProvidersSurface(config, {
                maxRetries: 0,
                includeModels: true,
                includeProviderVersions: true
            })
        ]);
        const elapsedMs = Math.round(performance.now() - startedAt);
        context.diagnostic(`concurrent identical pair: ${server.totalRequests} requests in ${elapsedMs}ms (peak active ${server.peakActive})`);

        assert.deepEqual(second, first);
        assert.equal(
            server.totalRequests,
            5,
            `expected two concurrent identical 5-operation surface reads to issue 5 requests (elapsed ${elapsedMs}ms)`
        );

        await readProvidersSurface(config, {
            maxRetries: 0,
            includeModels: true,
            includeProviderVersions: true
        });
        assert.equal(server.totalRequests, 10, "a later sequential read after settlement must issue 5 fresh requests");
    } finally {
        await server.close();
    }
});

test("Providers surface reads do not coalesce across distinct credentials, flags, deadlines, retry policy, AbortSignal, or custom fetch", async () => {
    const server = await startBoundedMockServer(10, 30);
    const config = { baseUrl: server.baseUrl, serviceToken: CONFIG.serviceToken };
    try {
        let customFetchCalls = 0;
        const customFetch: typeof globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
            customFetchCalls += 1;
            return answerAfter(30)(_input, init);
        }) as typeof globalThis.fetch;

        const cases: Array<{
            readonly label: string;
            readonly expectedRequests: number;
            readonly run: () => Promise<unknown>;
        }> = [
            {
                label: "distinct credentials",
                expectedRequests: 10,
                run: () =>
                    Promise.all([
                        readProvidersSurface(config, { maxRetries: 0, includeModels: true, includeProviderVersions: true }),
                        readProvidersSurface(
                            { ...config, serviceToken: "other-control-token" },
                            { maxRetries: 0, includeModels: true, includeProviderVersions: true }
                        )
                    ])
            },
            {
                label: "distinct read flags",
                expectedRequests: 9,
                run: () =>
                    Promise.all([
                        readProvidersSurface(config, { maxRetries: 0, includeModels: true, includeProviderVersions: true }),
                        readProvidersSurface(config, { maxRetries: 0, includeModels: false, includeProviderVersions: true })
                    ])
            },
            {
                label: "distinct deadlines",
                expectedRequests: 10,
                run: () =>
                    Promise.all([
                        readProvidersSurface(config, { maxRetries: 0, timeoutMs: 5000, includeModels: true, includeProviderVersions: true }),
                        readProvidersSurface(config, { maxRetries: 0, timeoutMs: 6000, includeModels: true, includeProviderVersions: true })
                    ])
            },
            {
                label: "distinct retry policy",
                expectedRequests: 10,
                run: () =>
                    Promise.all([
                        readProvidersSurface(config, { maxRetries: 0, includeModels: true, includeProviderVersions: true }),
                        readProvidersSurface(config, { maxRetries: 1, includeModels: true, includeProviderVersions: true })
                    ])
            },
            {
                label: "caller AbortSignal",
                expectedRequests: 10,
                run: () => {
                    const controller = new AbortController();
                    return Promise.all([
                        readProvidersSurface(config, {
                            maxRetries: 0,
                            signal: controller.signal,
                            includeModels: true,
                            includeProviderVersions: true
                        }),
                        readProvidersSurface(config, {
                            maxRetries: 0,
                            signal: controller.signal,
                            includeModels: true,
                            includeProviderVersions: true
                        })
                    ]);
                }
            }
        ];

        for (const testCase of cases) {
            server.resetCounters();
            await testCase.run();
            assert.equal(server.totalRequests, testCase.expectedRequests, `${testCase.label} must not coalesce`);
        }

        await Promise.all([
            readProvidersSurface(config, {
                maxRetries: 0,
                fetchImpl: customFetch,
                includeModels: true,
                includeProviderVersions: true
            }),
            readProvidersSurface(config, {
                maxRetries: 0,
                fetchImpl: customFetch,
                includeModels: true,
                includeProviderVersions: true
            })
        ]);
        assert.equal(customFetchCalls, 10, "custom fetch implementation must not coalesce");
    } finally {
        await server.close();
    }
});
