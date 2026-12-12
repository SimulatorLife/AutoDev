import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { CONTROL_API_AGENTS_OPERATION_NAME, CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME } from "@simulatorlife/autodev-core";

import { CONTROL_API_PATHS, fetchControlApi, fetchControlApiBinary, postControlApi } from "../src/lib/server/control-api.ts";

const AGENTS_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_AGENTS_OPERATION_NAME}`;
const AGENT_ENABLEMENT_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME}`;

const CONFIG = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "control-api-retry-test-token"
};

function transportError(code: string): Error {
    return new TypeError("fetch failed", { cause: { code } });
}

/**
A fetch that fails with each scripted error, then answers with the response.
*/
function scripted(
    failures: readonly Error[],
    response: () => Response = () => Response.json({ ok: true })
): { readonly fetchImpl: typeof fetch; readonly times: number[] } {
    const times: number[] = [];
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
        times.push(Date.now());
        const failure = failures[times.length - 1];
        return failure ? Promise.reject(failure) : Promise.resolve(response());
    }) as typeof fetch;
    return { fetchImpl, times };
}

test("a read retries a transport failure and then succeeds", async () => {
    const { fetchImpl, times } = scripted([transportError("ECONNRESET")]);
    const result = await fetchControlApi<unknown>(AGENTS_PATH, CONFIG, {
        fetchImpl,
        retryDelayMs: 1
    });
    assert.equal(result.kind, "ok");
    assert.equal(times.length, 2);
});

test("maxRetries counts retries after the first attempt", async () => {
    const failures = Array.from({ length: 10 }, () => transportError("ECONNREFUSED"));
    const { fetchImpl, times } = scripted(failures);
    const result = await fetchControlApi<unknown>("/control/agents", CONFIG, {
        fetchImpl,
        maxRetries: 3,
        retryDelayMs: 1
    });
    assert.equal(times.length, 4);
    assert.deepEqual(result, {
        kind: "unreachable",
        message: "Nothing is listening at the configured AutoDev Control API address."
    });
});

test("the default is two retries, three attempts in total", async () => {
    const failures = Array.from({ length: 10 }, () => transportError("ETIMEDOUT"));
    const { fetchImpl, times } = scripted(failures);
    await fetchControlApi<unknown>("/control/agents", CONFIG, {
        fetchImpl,
        retryDelayMs: 1
    });
    assert.equal(times.length, 3);
});

test("retry delay grows linearly with the retry number", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    const retryDelays = [40, 80, 120];
    const { fetchImpl, times } = scripted(retryDelays.map(() => transportError("ECONNRESET")));
    const result = fetchControlApi<unknown>("/control/agents", CONFIG, {
        fetchImpl,
        maxRetries: retryDelays.length,
        retryDelayMs: 40
    });
    await setImmediate();
    assert.deepEqual(times, [0]);

    for (const [index, delay] of retryDelays.entries()) {
        t.mock.timers.tick(delay - 1);
        await setImmediate();
        assert.equal(times.length, index + 1);
        t.mock.timers.tick(1);
        await setImmediate();
        assert.equal(times.length, index + 2);
    }

    assert.deepEqual(times, [0, 40, 120, 240]);
    assert.equal((await result).kind, "ok");
});

test("a failure that is not a retryable transport code is not retried", async () => {
    const { fetchImpl, times } = scripted([transportError("ENOTFOUND")]);
    const result = await fetchControlApi<unknown>("/control/agents", CONFIG, {
        fetchImpl,
        retryDelayMs: 1
    });
    assert.equal(times.length, 1);
    assert.equal(result.kind, "unreachable");
});

test("a service error answer is a result, never a retry", async () => {
    const { fetchImpl, times } = scripted([], () => Response.json({ error: { code: "boom", message: "no" } }, { status: 503 }));
    const result = await fetchControlApi<unknown>("/control/agents", CONFIG, {
        fetchImpl,
        retryDelayMs: 1
    });
    assert.equal(times.length, 1);
    assert.equal(result.kind, "http-error");
});

test("a mutation is never retried", async () => {
    const { fetchImpl, times } = scripted([transportError("ECONNRESET")]);
    const result = await postControlApi(AGENT_ENABLEMENT_PATH, { role: "x", enabled: true, expectedRevision: "a".repeat(64) }, CONFIG, {
        fetchImpl,
        maxRetries: 5,
        retryDelayMs: 1
    });
    assert.equal(times.length, 1);
    assert.equal(result.kind, "unreachable");
});

test("the deadline covers the whole retry sequence", async () => {
    const failures = Array.from({ length: 50 }, () => transportError("ECONNRESET"));
    const { fetchImpl, times } = scripted(failures);
    const started = Date.now();
    const result = await fetchControlApi<unknown>("/control/agents", CONFIG, {
        fetchImpl,
        maxRetries: 50,
        retryDelayMs: 50,
        timeoutMs: 120
    });
    assert.ok(Date.now() - started < 400, "ended near the deadline");
    assert.ok(times.length < 50, "stopped retrying at the deadline");
    assert.equal(result.kind, "unreachable");
    assert.equal(result.kind === "unreachable" ? result.timedOut : undefined, true);
});

test("a caller abort during the retry delay stops further attempts", async () => {
    const failures = Array.from({ length: 5 }, () => transportError("ECONNRESET"));
    const { fetchImpl, times } = scripted(failures);
    const caller = new AbortController();
    const read = fetchControlApi<unknown>("/control/agents", CONFIG, {
        fetchImpl,
        retryDelayMs: 200,
        signal: caller.signal,
        timeoutMs: 60_000
    });
    setTimeout(() => caller.abort(), 20);
    const result = await read;
    assert.equal(times.length, 1);
    assert.equal(result.kind, "unreachable");
    assert.equal(result.kind === "unreachable" ? result.timedOut === true : undefined, false);
});

test("an already-aborted caller signal is not reported as the deadline", async () => {
    const { fetchImpl } = scripted([]);
    const caller = new AbortController();
    caller.abort();
    const result = await fetchControlApi<unknown>("/control/agents", CONFIG, {
        fetchImpl,
        signal: caller.signal
    });
    assert.equal(result.kind, "unreachable");
    assert.equal(result.kind === "unreachable" ? result.timedOut === true : undefined, false);
});

test("the binary read shares the retry count and keeps its type validation", async () => {
    const path = "/control/playtesting/episodes/e1/media/f1?workspaceId=a%2Fb";
    const png = (): Response =>
        new Response(new Uint8Array([1, 2, 3]), {
            headers: { "content-type": "image/png" }
        });
    const retried = scripted([transportError("ECONNRESET")], png);
    const ok = await fetchControlApiBinary(path, CONFIG, {
        fetchImpl: retried.fetchImpl,
        retryDelayMs: 1
    });
    assert.equal(ok.kind, "ok");
    assert.equal(retried.times.length, 2);

    const wrongType = scripted([], () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }));
    const refused = await fetchControlApiBinary(path, CONFIG, {
        fetchImpl: wrongType.fetchImpl
    });
    assert.equal(refused.kind, "invalid-response");
    assert.equal(wrongType.times.length, 1);
});
