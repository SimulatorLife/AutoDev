import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { httpHealthProbe } from "@simulatorlife/autodev-runtime/platform/health-probe";
import { openlitHttpReady } from "@simulatorlife/autodev-runtime/platform/usage-stack";

interface FetchCall {
    readonly url: string;
    readonly init: RequestInit;
}

interface FetchStub {
    readonly calls: FetchCall[];
    restore(): void;
}

/**
Replace the global fetch so a probe can be exercised without a socket.
*/
function stubFetch(respond: (url: string) => unknown): FetchStub {
    const calls: FetchCall[] = [];
    const fetchMock = mock.method(globalThis, "fetch", (async (input: unknown, init: RequestInit = {}) => {
        const url = String(input);
        calls.push({ url, init });
        return respond(url);
    }) as unknown as typeof globalThis.fetch);
    return {
        calls,
        restore: () => {
            fetchMock.mock.restore();
        }
    };
}

test("a service that answers with a success status is healthy", async () => {
    const stub = stubFetch(() => ({ ok: true }));
    try {
        assert.equal(await httpHealthProbe("http://127.0.0.1:1/health")(), true);
        assert.equal(stub.calls.length, 1);
        assert.equal(stub.calls[0]?.url, "http://127.0.0.1:1/health");
    } finally {
        stub.restore();
    }
});

test("a service that answers with a failure status is not healthy", async () => {
    const stub = stubFetch(() => ({ ok: false }));
    try {
        assert.equal(await httpHealthProbe("http://127.0.0.1:1/health")(), false);
    } finally {
        stub.restore();
    }
});

test("an unreachable service reports not-ready instead of throwing", async () => {
    // Readiness waits poll this through a boolean contract, so a refused
    // connection has to arrive as `false` rather than reject.
    const stub = stubFetch(() => {
        throw new TypeError("fetch failed");
    });
    try {
        assert.equal(await httpHealthProbe("http://127.0.0.1:1/health")(), false);
    } finally {
        stub.restore();
    }
});

test("a caller may add fetch options, as Console does to bypass the HTTP cache", async () => {
    const stub = stubFetch(() => ({ ok: true }));
    try {
        const probe = httpHealthProbe("http://127.0.0.1:1/api/health", {
            cache: "no-store"
        });
        assert.equal(await probe(), true);
        assert.equal(stub.calls[0]?.init.cache, "no-store");
    } finally {
        stub.restore();
    }
});

test("the probe keeps its own request bound even when a caller supplies a signal", async () => {
    // The one-second ceiling is what keeps a service that accepts the connection
    // and then stalls from outliving the readiness wait driving it, so it must not
    // be something a caller's options can drop.
    const stub = stubFetch(() => ({ ok: true }));
    try {
        const controller = new AbortController();
        const callerSignal = controller.signal;
        const probe = httpHealthProbe("http://127.0.0.1:1/health", {
            signal: callerSignal
        });
        assert.equal(await probe(), true);
        const signal = stub.calls[0]?.init.signal;
        assert.ok(signal, "a probe must always carry a timeout signal");
        assert.notEqual(signal, callerSignal);
        controller.abort();
        assert.equal(signal.aborted, true);
    } finally {
        stub.restore();
    }
});

test("a cancelled caller does not start a health request", async () => {
    const stub = stubFetch(() => ({ ok: true }));
    try {
        const controller = new AbortController();
        controller.abort();
        const probe = httpHealthProbe("http://127.0.0.1:1/health", {
            signal: controller.signal
        });
        assert.equal(await probe(), false);
        assert.equal(stub.calls.length, 0);
    } finally {
        stub.restore();
    }
});

test("a health probe refuses redirects and cancels its unread body", async () => {
    let isCancelled = false;
    const body = new ReadableStream({
        cancel() {
            isCancelled = true;
        }
    });
    const stub = stubFetch(() => new Response(body));
    try {
        const probe = httpHealthProbe("http://127.0.0.1:1/health", {
            redirect: "follow"
        });
        assert.equal(await probe(), true);
        assert.equal(stub.calls[0]?.init.redirect, "error");
        assert.equal(isCancelled, true);
    } finally {
        stub.restore();
    }
});

test("OpenLIT readiness asks for the page OpenLIT serves, not its redirecting root", async () => {
    // OpenLIT's root answers 307 -> /dashboard, and the probe refuses redirects,
    // so probing the root failed every install against a healthy OpenLIT.
    const stub = stubFetch((url) => ({
        ok: new URL(url).pathname === "/dashboard"
    }));
    try {
        assert.equal(await openlitHttpReady(), true);
        assert.equal(stub.calls[0]?.url, "http://127.0.0.1:3000/dashboard");
    } finally {
        stub.restore();
    }
});
