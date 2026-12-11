import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_SCHEMA_ID,
    CONTROL_API_PROVIDER_VERSIONS_SCHEMA_ID,
    CONTROL_API_PROVIDER_VERSIONS_SOURCE,
    type ControlApiModelRecord,
    LOCAL_CONTROL_API_ACTOR,
    providerModelDiscoverySchema
} from "@simulatorlife/autodev-core";

import {
    providerDiscoverySummaries,
    providerModelAvailability,
    providerModelChoices,
    type ProviderModelDiscoveryState,
    providerModelDiscoveryView,
    providerModelRows,
    unsupportedProviderModels
} from "../src/features/providers/provider-model-discovery.ts";
import { fetchProviderModelDiscovery, fetchProviders, fetchProviderVersions } from "../src/lib/server/control-api.ts";

const config = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "server-only-fixture-token"
};

function response(discovery: unknown): Response {
    return Response.json({
        ok: true,
        data: {
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                { provider: "antigravity-gemini", discovery },
                {
                    provider: "copilot",
                    discovery: {
                        status: "unavailable",
                        source: null,
                        lastAttemptAt: null,
                        reason: "No machine-readable model listing is configured."
                    }
                }
            ]
        }
    });
}

test("provider model discovery reads the authenticated Runtime projection", async () => {
    const requests: Array<{ url: string; method: string; headers: Headers }> = [];
    const result = await fetchProviderModelDiscovery(config, {
        fetchImpl: async (input, init) => {
            const request = new Request(input, init);
            requests.push({
                url: request.url,
                method: request.method,
                headers: request.headers
            });
            return response({
                status: "observed",
                source: "agy models",
                observedAt: "2026-10-14T12:00:00.000Z",
                lastAttemptAt: "2026-10-14T12:00:00.000Z",
                models: [
                    {
                        id: "gemini-3.8-flash-low",
                        displayName: "Gemini Flash Low",
                        routeability: { status: "supported" }
                    },
                    {
                        id: "gpt-oss-120b-medium",
                        displayName: "GPT OSS Medium",
                        routeability: {
                            status: "unsupported",
                            reason: "Runtime has no route for this model ID."
                        }
                    }
                ]
            });
        }
    });

    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.providers[0]?.discovery.status, "observed");
    assert.equal(result.data.providers[1]?.discovery.status, "unavailable");
    assert.deepEqual(requests, [
        {
            url: `http://127.0.0.1:4101/control/operations/${CONTROL_API_PROVIDER_MODELS_OPERATION_NAME}`,
            method: "GET",
            headers: new Headers({
                authorization: `Bearer ${config.serviceToken}`,
                "x-autodev-actor": LOCAL_CONTROL_API_ACTOR,
                accept: "application/json"
            })
        }
    ]);
});

test("provider catalog Console reads use the generated Incur operations", async () => {
    const requests: Request[] = [];
    const responses: Readonly<Record<string, unknown>> = {
        [CONTROL_API_PROVIDERS_OPERATION_NAME]: {
            schema: CONTROL_API_PROVIDERS_SCHEMA_ID,
            orchestratorTier: "orchestrator",
            quotaAxi: null,
            tiers: [],
            providers: []
        },
        [CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME]: {
            schema: CONTROL_API_PROVIDER_VERSIONS_SCHEMA_ID,
            source: CONTROL_API_PROVIDER_VERSIONS_SOURCE,
            providers: []
        }
    };
    const fetchImpl: typeof fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push(request);
        const operation = new URL(request.url).pathname.split("/").at(-1)!;
        const data = responses[operation];
        assert.ok(data, `generated provider operation is known: ${operation}`);
        return Response.json({ ok: true, data });
    };

    const providers = await fetchProviders(config, { fetchImpl });
    const versions = await fetchProviderVersions(config, { fetchImpl });

    assert.equal(providers.kind, "ok");
    assert.equal(versions.kind, "ok");
    assert.deepEqual(
        requests.map((request) => request.url),
        [
            `http://127.0.0.1:4101/control/operations/${CONTROL_API_PROVIDERS_OPERATION_NAME}`,
            `http://127.0.0.1:4101/control/operations/${CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME}`
        ]
    );
    for (const request of requests) {
        assert.equal(request.method, "GET");
        assert.equal(request.headers.get("authorization"), `Bearer ${config.serviceToken}`);
        assert.equal(request.headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
        assert.equal(request.headers.get("accept"), "application/json");
    }
});

test("provider discovery preserves stale state instead of treating it as current", async () => {
    const result = await fetchProviderModelDiscovery(config, {
        fetchImpl: async () =>
            response({
                status: "stale",
                source: "agy models",
                observedAt: "2026-10-14T11:00:00.000Z",
                lastAttemptAt: "2026-10-14T12:00:00.000Z",
                reason: "Provider listing timed out.",
                models: [
                    {
                        id: "gemini-3.8-flash-low",
                        displayName: null,
                        routeability: { status: "supported" }
                    }
                ]
            })
    });

    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    const discovery = result.data.providers[0]?.discovery;
    assert.equal(discovery?.status, "stale");
    if (discovery?.status !== "stale") {
        return;
    }

    assert.equal(discovery.reason, "Provider listing timed out.");
    assert.equal(discovery.models[0]?.id, "gemini-3.8-flash-low");
});

test("provider discovery rejects malformed states and duplicate IDs as one invalid response", async () => {
    const invalidSnapshots = [
        {
            status: "observed",
            source: "agy models",
            observedAt: "2026-10-14T12:00:00.000Z",
            lastAttemptAt: "2026-10-14T12:00:00.000Z",
            models: [
                {
                    id: "gemini-3.8-flash-low",
                    displayName: null,
                    routeability: { status: "unsupported", reason: " " }
                }
            ]
        },
        {
            status: "observed",
            source: "agy models",
            observedAt: "2026-10-14T12:00:00.000Z",
            lastAttemptAt: "2026-10-14T12:00:00.000Z",
            models: [
                {
                    id: "gemini-3.8-flash-low",
                    displayName: null,
                    routeability: { status: "supported" }
                },
                {
                    id: "gemini-3.8-flash-low",
                    displayName: "duplicate",
                    routeability: { status: "supported" }
                }
            ]
        },
        {
            status: "observed",
            source: "agy models",
            observedAt: "not-a-timestamp",
            lastAttemptAt: "2026-10-14T12:00:00.000Z",
            models: []
        }
    ];

    for (const snapshot of invalidSnapshots) {
        const result = await fetchProviderModelDiscovery(config, {
            fetchImpl: async () => response(snapshot)
        });
        assert.equal(result.kind, "invalid-response");
        if (result.kind === "invalid-response") {
            assert.equal(result.code, "autodev_control_api_invalid_provider_model_discovery_response");
        }
    }
});

test("declared model evidence requires an HTTPS source and no account observation", () => {
    const declaration = {
        status: "declared",
        source: "https://docs.github.com/example#models",
        models: [
            {
                id: "gpt-5.3-codex",
                displayName: null,
                routeability: { status: "supported" }
            }
        ]
    };
    assert.deepEqual(providerModelDiscoverySchema.parse(declaration), declaration);
    for (const invalid of [
        { ...declaration, source: "javascript:alert(1)" },
        { ...declaration, models: [] },
        { ...declaration, observedAt: "2026-11-29T12:00:00.000Z" }
    ]) {
        assert.equal(providerModelDiscoverySchema.safeParse(invalid).success, false);
    }
});

test("provider availability keeps observed, stale, unsupported, and unavailable distinct", () => {
    const discovery: ProviderModelDiscoveryState = {
        status: "available",
        data: {
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                {
                    provider: "antigravity-gemini",
                    discovery: {
                        status: "observed",
                        source: "agy models",
                        observedAt: "2026-10-14T12:00:00.000Z",
                        lastAttemptAt: "2026-10-14T12:00:00.000Z",
                        models: [
                            {
                                id: "gemini-3.8-flash-low",
                                displayName: null,
                                routeability: { status: "supported" }
                            },
                            {
                                id: "gpt-oss-120b-medium",
                                displayName: "GPT OSS Medium",
                                routeability: {
                                    status: "unsupported",
                                    reason: "Runtime has no route for this model ID."
                                }
                            }
                        ]
                    }
                },
                {
                    provider: "minimax",
                    discovery: {
                        status: "stale",
                        source: "MiniMax model list",
                        observedAt: "2026-10-14T11:00:00.000Z",
                        lastAttemptAt: "2026-10-14T12:00:00.000Z",
                        reason: "The provider model request timed out.",
                        models: [
                            {
                                id: "MiniMax-M3.1-Flash-Preview",
                                displayName: null,
                                routeability: { status: "supported" }
                            }
                        ]
                    }
                },
                {
                    provider: "copilot",
                    discovery: {
                        status: "unavailable",
                        source: null,
                        lastAttemptAt: null,
                        reason: "No machine-readable model listing is configured."
                    }
                }
            ]
        }
    };

    assert.deepEqual(
        providerModelChoices(discovery, "antigravity-gemini").map(({ id }) => id),
        ["gemini-3.8-flash-low"]
    );
    assert.deepEqual(unsupportedProviderModels(discovery), [
        {
            provider: "antigravity-gemini",
            id: "gpt-oss-120b-medium",
            displayName: "GPT OSS Medium",
            reason: "Runtime has no route for this model ID.",
            discoveryStatus: "observed"
        }
    ]);
    assert.deepEqual(providerModelAvailability(discovery, "antigravity-gemini", "gemini-3.8-flash-low"), {
        status: "observed",
        source: "agy models"
    });
    assert.deepEqual(providerModelAvailability(discovery, "antigravity-gemini", "gpt-oss-120b-medium"), {
        status: "unsupported",
        reason: "Runtime has no route for this model ID.",
        discoveryStatus: "observed"
    });
    assert.deepEqual(providerModelAvailability(discovery, "antigravity-gemini", "no-longer-listed"), {
        status: "not-listed",
        reason: "The current provider listing does not include this model."
    });
    assert.deepEqual(providerModelAvailability(discovery, "minimax", "MiniMax-M3.1-Flash-Preview"), {
        status: "stale",
        reason: "The provider model request timed out."
    });
    assert.deepEqual(providerModelAvailability(discovery, "copilot", "copilot-new-model"), {
        status: "unavailable",
        reason: "No machine-readable model listing is configured."
    });
    assert.equal(providerDiscoverySummaries(discovery)[0]?.modelCount, 2, "an observed listing retains its actual total, including unsupported IDs");
    assert.equal(
        providerModelDiscoveryView(
            {
                status: "available",
                data: {
                    schema: "autodev-control-provider-model-discovery-v2",
                    source: "runtime-provider-discovery",
                    providers: [
                        {
                            provider: "empty",
                            discovery: {
                                status: "observed",
                                source: "empty fixture",
                                observedAt: "2026-10-14T12:00:00.000Z",
                                lastAttemptAt: "2026-10-14T12:00:00.000Z",
                                models: []
                            }
                        }
                    ]
                }
            },
            "empty"
        ).status,
        "observed",
        "an observed-empty listing is not rendered as unavailable"
    );
});

test("model rows keep routing assignment separate from provider availability", () => {
    const configuredUnsupported: ControlApiModelRecord = {
        id: "gpt-oss-120b-medium",
        provider: "antigravity-gemini",
        tiers: ["default"],
        displayName: "Configured static name",
        enablement: {
            enabled: true,
            mutable: false,
            convergence: {
                convergence: "not-observed",
                desiredGeneration: "enabled=true",
                observedGeneration: "enabled=true",
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: "Not observed."
            }
        }
    };
    const discovery: ProviderModelDiscoveryState = {
        status: "available",
        data: {
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                {
                    provider: "antigravity-gemini",
                    discovery: {
                        status: "observed",
                        source: "agy models",
                        observedAt: "2026-10-14T12:00:00.000Z",
                        lastAttemptAt: "2026-10-14T12:00:00.000Z",
                        models: [
                            {
                                id: "gemini-3.8-flash-low",
                                displayName: "Gemini Flash Low",
                                routeability: { status: "supported" }
                            },
                            {
                                id: configuredUnsupported.id,
                                displayName: null,
                                routeability: {
                                    status: "unsupported",
                                    reason: "Runtime has no route for this model ID."
                                }
                            }
                        ]
                    }
                }
            ]
        }
    };
    const rows = providerModelRows([configuredUnsupported], discovery);
    assert.deepEqual(
        rows.map(({ id, enablement, tiers, availability }) => ({
            id,
            enablement,
            tiers,
            availability: availability.status
        })),
        [
            {
                id: "gemini-3.8-flash-low",
                enablement: null,
                tiers: [],
                availability: "observed"
            }
        ],
        "current provider discovery adds routeable IDs and does not pass unsupported IDs through the routing catalog"
    );

    const discoveryUnavailable: ProviderModelDiscoveryState = {
        status: "unavailable",
        message: "Control API discovery could not be read."
    };
    const configuredRows = providerModelRows([configuredUnsupported], discoveryUnavailable);
    assert.equal(configuredRows.length, 1);
    assert.equal(configuredRows[0]?.availability.status, "not-observed");
    assert.equal(
        configuredRows[0]?.enablement,
        configuredUnsupported.enablement,
        "an unavailable discovery read does not erase independent routing state"
    );
});
