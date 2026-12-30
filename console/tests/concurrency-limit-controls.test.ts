import assert from "node:assert/strict";
import test, { mock } from "node:test";

import type { ControlApiConcurrencyStatus, ReconciliationView } from "@simulatorlife/autodev-core";
import { NextRequest } from "next/server.js";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { POST } from "../app/api/agents/concurrency/route.ts";
import { ConcurrencyLimitControl } from "../src/features/agents/ConcurrencyLimitControl.ts";
import { updateRuntimeConcurrency } from "../src/lib/server/control-api.ts";

/**
The reconciliation view the Runtime publishes with the write.

The limit is applied by the router's own concurrency manager, in the process
that serves the write, so a successful write is a converged one -- the
observed generation is the limit that is now enforced. The other convergence
words are what the Console has to be able to read without inventing a
verdict of its own.
*/
function mockReconciliation(
    convergence: ReconciliationView["status"]["convergence"],
    desiredGeneration: string | null,
    observedGeneration: string | null
): ReconciliationView {
    return {
        status: {
            convergence,
            desiredGeneration,
            observedGeneration,
            lastApplyAt: "2026-10-29T12:00:00.000Z",
            lastObservationAt: observedGeneration === null ? null : "2026-10-29T12:00:00.000Z",
            lastError: null,
            explanation: "The runtime has observed the latest desired generation."
        },
        history: []
    };
}

const mockUnlimitedConcurrency: ControlApiConcurrencyStatus = {
    scope: "router-admitted-child-requests",
    configSource: "default",
    configFileExists: true,
    maxConcurrentThreadsPerSession: null,
    effectivePerSessionLimit: null,
    activeSubagentThreads: 0,
    activeSessions: 1,
    denials: 0,
    revision: 1
};

const mockBoundedConcurrency: ControlApiConcurrencyStatus = {
    scope: "router-admitted-child-requests",
    configSource: "config_file",
    configFileExists: true,
    maxConcurrentThreadsPerSession: 8,
    effectivePerSessionLimit: 8,
    activeSubagentThreads: 2,
    activeSessions: 1,
    denials: 0,
    revision: 2
};

const mockStoredOverrideConcurrency: ControlApiConcurrencyStatus = {
    scope: "router-admitted-child-requests",
    configSource: "stored_override",
    configFileExists: true,
    maxConcurrentThreadsPerSession: 8,
    effectivePerSessionLimit: 4,
    activeSubagentThreads: 1,
    activeSessions: 1,
    denials: 1,
    revision: 3
};

function requestFromFetch(input: RequestInfo | URL, init?: RequestInit): Request {
    return input instanceof Request ? input : new Request(input, init);
}

test("ConcurrencyLimitControl renders not-observed when concurrency is undefined", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: undefined,
            returnTo: "/agents"
        })
    );
    assert.match(markup, /data-status="not-observed"/);
    assert.match(markup, />Not observed</);
});

test("ConcurrencyLimitControl renders stepper and checked Unlimited button when limit is null", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: mockUnlimitedConcurrency,
            returnTo: "/agents"
        })
    );
    assert.match(markup, /action="\/api\/agents\/concurrency"/);
    assert.match(markup, /name="returnTo" value="\/agents"/);
    assert.match(markup, /name="revision" value="1"/);
    assert.match(markup, /data-concurrency-stepper="true"/);
    assert.match(markup, />∞<\/span>/);
    assert.match(markup, /data-concurrency-unlimited="true"/);
    assert.match(markup, /<button[^>]*disabled=""[^>]*aria-pressed="true"[^>]*data-concurrency-unlimited="true"/);
    // Nothing declared a limit, so the limit in force is the router's default.
    // It is not the config file's limit, and saying so is the point: the
    // Runtime publishes the source rather than the Console inferring it.
    assert.match(markup, /Default configuration/);
    assert.doesNotMatch(markup, /From config file/);
    assert.match(markup, /• rev 1/);
});

test("ConcurrencyLimitControl renders numeric value and unchecked Unlimited button when limit is set", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: mockBoundedConcurrency,
            returnTo: "/agents/orchestrator"
        })
    );
    assert.match(markup, /action="\/api\/agents\/concurrency"/);
    assert.match(markup, /name="returnTo" value="\/agents\/orchestrator"/);
    assert.match(markup, /name="revision" value="2"/);
    assert.match(markup, />8<\/span>/);
    assert.match(markup, /aria-pressed="false"/);
    // The limit in force is the config file's own limit, and the page says so.
    // The Runtime used to publish the config file's *location* under this field,
    // so this branch was unreachable and every configured limit was labelled a
    // default -- a claim about a cap the operator had set themselves.
    assert.match(markup, /From config file/);
    assert.doesNotMatch(markup, /Default configuration/);
    assert.match(markup, /• rev 2/);
    // Should step down to 7 and step up to 9
    assert.match(markup, /name="setLimit"/);
    assert.match(markup, /value="7"/);
    assert.match(markup, /value="9"/);
});

test("ConcurrencyLimitControl clamps a step to the range a concurrency limit may take", () => {
    const atCeiling = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: { ...mockBoundedConcurrency, effectivePerSessionLimit: 999, maxConcurrentThreadsPerSession: 999 },
            returnTo: "/agents"
        })
    );
    // The ceiling holds: there is no step up from the maximum.
    assert.match(atCeiling, /<button\b(?=[^>]*name="setLimit")(?=[^>]*disabled="")[^>]*data-step="concurrency-plus"/u);
    assert.match(atCeiling, /<button\b(?=[^>]*name="setLimit")(?=[^>]*value="998")[^>]*data-step="concurrency-minus"/u);

    const atFloor = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: { ...mockBoundedConcurrency, effectivePerSessionLimit: 0, maxConcurrentThreadsPerSession: 0 },
            returnTo: "/agents"
        })
    );
    // The floor holds: there is no step down from zero. Zero is a real
    // limit here -- "no subagent threads at all" is a decision an operator can
    // make -- so it is a floor rather than a value the control steps past.
    assert.match(atFloor, /<button\b(?=[^>]*name="setLimit")(?=[^>]*disabled="")[^>]*data-step="concurrency-minus"/u);
    assert.match(atFloor, /<button\b(?=[^>]*name="setLimit")(?=[^>]*value="1")[^>]*data-step="concurrency-plus"/u);
});

test("ConcurrencyLimitControl steps an unlimited limit from the limit the config file declares", () => {
    const fromConfigFile = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: { ...mockUnlimitedConcurrency, maxConcurrentThreadsPerSession: 4 },
            returnTo: "/agents"
        })
    );
    // An unlimited limit has no number to step from, so it steps from the
    // limit the config file declares.
    assert.match(fromConfigFile, /<button\b(?=[^>]*name="setLimit")(?=[^>]*value="3")[^>]*data-step="concurrency-minus"/u);
    assert.match(fromConfigFile, /<button\b(?=[^>]*name="setLimit")(?=[^>]*value="5")[^>]*data-step="concurrency-plus"/u);

    // No file declared a limit, so the stepper starts at the router's default.
    const fromDefault = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: mockUnlimitedConcurrency,
            returnTo: "/agents"
        })
    );
    assert.match(fromDefault, /<button\b(?=[^>]*name="setLimit")(?=[^>]*value="7")[^>]*data-step="concurrency-minus"/u);
    assert.match(fromDefault, /<button\b(?=[^>]*name="setLimit")(?=[^>]*value="9")[^>]*data-step="concurrency-plus"/u);
});

test("ConcurrencyLimitControl renders stored override warning and reset button", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: mockStoredOverrideConcurrency,
            returnTo: "/agents"
        })
    );
    assert.match(markup, /Stored override active/);
    assert.match(markup, /\(config file: 8\)/);
    assert.match(markup, /data-concurrency-reset="true"/);
    assert.match(markup, /name="resetToConfigFile"/);
    assert.match(markup, /value="true"/);
    assert.match(markup, /Reset to config/);
});

test("ConcurrencyLimitControl says the source of the limit is not observed when the Runtime did not publish one", () => {
    // The Runtime publishes where the limit in force came from. A response that
    // carries the limit but no source has not told the Console where the cap
    // came from, and "Default configuration" would be a claim it cannot make.
    const markup = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: {
                scope: "router-admitted-child-requests",
                configFileExists: true,
                maxConcurrentThreadsPerSession: 8,
                effectivePerSessionLimit: 8,
                activeSubagentThreads: 0,
                activeSessions: 0,
                denials: 0,
                revision: 4
            },
            returnTo: "/agents"
        })
    );

    assert.match(markup, /Not observed/);
    assert.doesNotMatch(markup, /From config file/);
    assert.doesNotMatch(markup, /Default configuration/);
    assert.match(markup, /data-concurrency-source="not-observed"/);
});

test("ConcurrencyLimitControl says the config file was not read rather than naming its contents", () => {
    // The Runtime publishes the config file's limit only when it read the file.
    // An absent limit is a file that was there and could not be read -- so the
    // cap the operator configured is not the cap in force, and the page must
    // not claim the file's contents.
    const unreadConfigFile: ControlApiConcurrencyStatus = {
        scope: "router-admitted-child-requests",
        configSource: "config_file",
        configFileExists: true,
        effectivePerSessionLimit: null,
        activeSubagentThreads: 0,
        activeSessions: 0,
        denials: 0,
        revision: 1
    };

    const markup = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: unreadConfigFile,
            returnTo: "/agents"
        })
    );

    assert.match(markup, /Config file not read/);
    assert.doesNotMatch(markup, /From config file/);
    assert.doesNotMatch(markup, /Unlimited<\/span>/);
    // The limit in force is still the router's default, and that is a fact.
    assert.match(markup, />∞<\/span>/);
});

test("ConcurrencyLimitControl says the config file was not read beside a stored override", () => {
    // The stored override is in force, and the file's own limit is unknown.
    // "Unlimited" there would be a claim about a file nobody read.
    const markup = renderToStaticMarkup(
        React.createElement(ConcurrencyLimitControl, {
            concurrency: {
                scope: "router-admitted-child-requests",
                configSource: "stored_override",
                configFileExists: true,
                effectivePerSessionLimit: 4,
                activeSubagentThreads: 0,
                activeSessions: 0,
                denials: 0,
                revision: 7
            },
            returnTo: "/agents"
        })
    );

    assert.match(markup, /Stored override active/);
    assert.match(markup, /\(config file: not read\)/);
    assert.doesNotMatch(markup, /config file: Unlimited/);
});

test("updateRuntimeConcurrency uses the generated operation path and contract", async () => {
    let captured: Request | undefined;
    const result = await updateRuntimeConcurrency(
        { maxConcurrentThreadsPerSession: 12, revision: 2 },
        { baseUrl: "http://runtime.test", serviceToken: "server-secret" },
        {
            fetchImpl: async (input, init) => {
                captured = requestFromFetch(input, init);
                return Response.json({
                    ok: true,
                    data: {
                        schema: "autodev-control-concurrency-v2",
                        concurrency: {
                            scope: "router-admitted-child-requests",
                            configSource: "stored_override",
                            configFileExists: true,
                            maxConcurrentThreadsPerSession: 8,
                            effectivePerSessionLimit: 12,
                            activeSubagentThreads: 0,
                            activeSessions: 0,
                            denials: 0,
                            revision: 3
                        },
                        reconciliation: mockReconciliation("converged", "limit:12", "limit:12")
                    }
                });
            }
        }
    );

    assert.equal(result.kind, "ok");
    assert.ok(captured);
    assert.equal(captured.url, "http://runtime.test/control/operations/update-runtime-concurrency");
    assert.equal(captured.method, "PATCH");
    assert.equal(captured.headers.get("authorization"), "Bearer server-secret");
    assert.equal(captured.headers.get("x-autodev-actor"), "autodev-local");
    assert.deepEqual(await captured.clone().json(), {
        maxConcurrentThreadsPerSession: 12,
        revision: 2
    });
});

test("POST /api/agents/concurrency rejects non-same-origin requests", async () => {
    const request = new NextRequest("http://console.test/api/agents/concurrency", {
        method: "POST",
        headers: {
            origin: "http://attacker.test",
            host: "console.test",
            "sec-fetch-site": "cross-site",
            "content-type": "application/x-www-form-urlencoded"
        },
        body: "returnTo=/agents&setLimit=10"
    });

    const response = await POST(request);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "/agents?control=failed");
});

test("POST /api/agents/concurrency sets numeric limit and redirects to returnTo", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "test-token";

    let requestBody: unknown;
    const fetchMock = mock.method(globalThis, "fetch", (async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestBody = await requestFromFetch(_input, init).json();
        return Response.json({
            ok: true,
            data: {
                schema: "autodev-control-concurrency-v2",
                concurrency: {
                    scope: "router-admitted-child-requests",
                    configSource: "stored_override",
                    configFileExists: true,
                    maxConcurrentThreadsPerSession: 8,
                    effectivePerSessionLimit: 10,
                    activeSubagentThreads: 0,
                    activeSessions: 0,
                    denials: 0,
                    revision: 2
                },
                reconciliation: mockReconciliation("converged", "limit:10", "limit:10")
            }
        });
    }) as typeof fetch);

    try {
        const request = new NextRequest("http://console.test/api/agents/concurrency", {
            method: "POST",
            headers: {
                origin: "http://console.test",
                host: "console.test",
                "sec-fetch-site": "same-origin",
                "content-type": "application/x-www-form-urlencoded"
            },
            body: "returnTo=/agents&setLimit=10&revision=1"
        });

        const response = await POST(request);
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/agents");
        assert.deepEqual(requestBody, {
            maxConcurrentThreadsPerSession: 10,
            revision: 1
        });
    } finally {
        fetchMock.mock.restore();
        if (previousToken === undefined) {
            delete process.env.AUTODEV_CONTROL_API_TOKEN;
        } else {
            process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        }
    }
});

test("POST /api/agents/concurrency says the write was not observed rather than claiming the limit", async () => {
    // The write was accepted, but the Runtime has not observed the limit it is
    // enforcing. Redirecting as if it had would tell the operator that the limit
    // they asked for is the one in force, which is the claim the Runtime did not
    // make.
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "test-token";

    const fetchMock = mock.method(globalThis, "fetch", (async () => {
        return Response.json({
            ok: true,
            data: {
                schema: "autodev-control-concurrency-v2",
                concurrency: {
                    scope: "router-admitted-child-requests",
                    configSource: "stored_override",
                    configFileExists: true,
                    maxConcurrentThreadsPerSession: 8,
                    effectivePerSessionLimit: 8,
                    activeSubagentThreads: 0,
                    activeSessions: 0,
                    denials: 0,
                    revision: 2
                },
                reconciliation: mockReconciliation("pending", "limit:10", null)
            }
        });
    }) as typeof fetch);

    try {
        const request = new NextRequest("http://console.test/api/agents/concurrency", {
            method: "POST",
            headers: {
                origin: "http://console.test",
                host: "console.test",
                "sec-fetch-site": "same-origin",
                "content-type": "application/x-www-form-urlencoded"
            },
            body: "returnTo=/agents&setLimit=10&revision=1"
        });

        const response = await POST(request);
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/agents?control=failed&refusal=not_observed");
    } finally {
        fetchMock.mock.restore();
        if (previousToken === undefined) {
            delete process.env.AUTODEV_CONTROL_API_TOKEN;
        } else {
            process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        }
    }
});

test("a concurrency operation response without reconciliation is invalid", async () => {
    const result = await updateRuntimeConcurrency(
        { maxConcurrentThreadsPerSession: 12 },
        { baseUrl: "http://runtime.test", serviceToken: "server-secret" },
        {
            fetchImpl: async () =>
                Response.json({
                    ok: true,
                    data: {
                        schema: "autodev-control-concurrency-v2",
                        concurrency: {
                            scope: "router-admitted-child-requests",
                            configSource: "stored_override",
                            configFileExists: true,
                            maxConcurrentThreadsPerSession: 8,
                            effectivePerSessionLimit: 12,
                            activeSubagentThreads: 0,
                            activeSessions: 0,
                            denials: 0,
                            revision: 3
                        }
                    }
                })
        }
    );

    assert.equal(result.kind, "invalid-response");
    assert.equal(result.code, "autodev_control_api_invalid_concurrency_response");
});

test("POST /api/agents/concurrency handles conflict (409) with refusal=conflicted", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "test-token";

    const fetchMock = mock.method(globalThis, "fetch", (async () => {
        return Response.json(
            {
                code: "autodev_control_api_conflict",
                message: "Revision conflict"
            },
            { status: 409 }
        );
    }) as typeof fetch);

    try {
        const request = new NextRequest("http://console.test/api/agents/concurrency", {
            method: "POST",
            headers: {
                origin: "http://console.test",
                host: "console.test",
                "sec-fetch-site": "same-origin",
                "content-type": "application/x-www-form-urlencoded"
            },
            body: "returnTo=/agents&setLimit=10&revision=1"
        });

        const response = await POST(request);
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/agents?control=failed&refusal=conflicted");
    } finally {
        fetchMock.mock.restore();
        if (previousToken === undefined) {
            delete process.env.AUTODEV_CONTROL_API_TOKEN;
        } else {
            process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        }
    }
});

test("POST /api/agents/concurrency resets to config file and redirects", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "test-token";

    let requestBody: unknown;
    const fetchMock = mock.method(globalThis, "fetch", (async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestBody = await requestFromFetch(_input, init).json();
        return Response.json({
            ok: true,
            data: {
                schema: "autodev-control-concurrency-v2",
                concurrency: {
                    scope: "router-admitted-child-requests",
                    configSource: "config_file",
                    configFileExists: true,
                    maxConcurrentThreadsPerSession: 8,
                    effectivePerSessionLimit: 8,
                    activeSubagentThreads: 0,
                    activeSessions: 0,
                    denials: 0,
                    revision: 4
                },
                reconciliation: mockReconciliation("converged", "limit:8", "limit:8")
            }
        });
    }) as typeof fetch);

    try {
        const request = new NextRequest("http://console.test/api/agents/concurrency", {
            method: "POST",
            headers: {
                origin: "http://console.test",
                host: "console.test",
                "sec-fetch-site": "same-origin",
                "content-type": "application/x-www-form-urlencoded"
            },
            body: "returnTo=/agents/orchestrator&resetToConfigFile=true&revision=3"
        });

        const response = await POST(request);
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/agents/orchestrator");
        assert.deepEqual(requestBody, {
            resetToConfigFile: true,
            revision: 3
        });
    } finally {
        fetchMock.mock.restore();
        if (previousToken === undefined) {
            delete process.env.AUTODEV_CONTROL_API_TOKEN;
        } else {
            process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        }
    }
});
