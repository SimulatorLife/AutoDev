import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    CONTROL_API_CONTRACT,
    CONTROL_API_CONTRACT_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    LOCAL_CONTROL_API_ACTOR
} from "@simulatorlife/autodev-core";

import { readControlApiConfig, verifyControlApiCompatibility } from "../src/shared/control-api-preflight.ts";

const config = {
    baseUrl: "http://control-api.test",
    serviceToken: "control-api-preflight-test-token"
};
const contractOperationPath = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONTRACT_OPERATION_NAME}`;
const evaluationsOperationPath = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`;
const providersOperationPath = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`;
const providerModelsOperationPath = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDER_MODELS_OPERATION_NAME}`;
const playtestingCapabilitiesOperationPath = `${CONTROL_API_OPERATIONS_PATH}/playtesting/capabilities`;
const playtestingReadinessOperationPath = `${CONTROL_API_OPERATIONS_PATH}/playtesting/readDataReadiness`;
const playtestingCapabilitiesData = {
    schema: "autodev-control-playtesting-capabilities-v3",
    workspaceId: "autodev-dev-probe/not-configured",
    modeReadiness: {
        "adapter-accelerated": { status: "unavailable", reasons: [] },
        "autonomous-visual": { status: "unavailable", reasons: [], targetStore: "available", targets: [] },
        "scripted-regression": { status: "unavailable", reasons: [] }
    }
};

/**
A response body can be read once, and the startup wait probes the Control API
more than once. The fixture therefore hands out a fresh response per request.
*/
function controlApiFixture(overrides: Readonly<Record<string, () => Response>> = {}): {
    readonly fetch: typeof fetch;
    readonly paths: string[];
    readonly requests: { readonly path: string; readonly search: string; readonly method: string; readonly body: string }[];
} {
    const paths: string[] = [];
    const requests: { readonly path: string; readonly search: string; readonly method: string; readonly body: string }[] = [];
    const responses: Readonly<Record<string, () => Response>> = {
        [contractOperationPath]: () =>
            Response.json({
                data: {
                    schema: CONTROL_API_CONTRACT.schema,
                    version: CONTROL_API_CONTRACT.version
                }
            }),
        [providersOperationPath]: () =>
            Response.json({
                ok: true,
                data: {
                    schema: "autodev-control-providers-v5",
                    orchestratorTier: "balanced",
                    quotaAxi: null,
                    tiers: [],
                    providers: []
                }
            }),
        [providerModelsOperationPath]: () =>
            Response.json({
                ok: true,
                data: {
                    schema: "autodev-control-provider-model-discovery-v2",
                    source: "runtime-provider-discovery",
                    providers: []
                }
            }),
        [playtestingCapabilitiesOperationPath]: () =>
            Response.json({
                ok: true,
                data: playtestingCapabilitiesData
            }),
        [playtestingReadinessOperationPath]: () =>
            Response.json({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-readiness-v1",
                    workspaceId: "autodev-dev-probe/not-configured",
                    status: "initializing"
                },
                meta: { command: "playtesting.readDataReadiness", duration: "1ms" }
            }),
        [evaluationsOperationPath]: () =>
            Response.json({
                data: {
                    schema: "autodev-control-evaluations-v1",
                    source: "openlit_evaluation",
                    readOnly: true,
                    totalEvaluations: 0,
                    truncated: false,
                    evaluations: []
                }
            }),
        ...overrides
    };
    const fetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        paths.push(url.pathname);
        requests.push({
            path: url.pathname,
            search: url.search,
            method: init?.method ?? "GET",
            body: typeof init?.body === "string" ? init.body : ""
        });
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("authorization"), `Bearer ${config.serviceToken}`);
        assert.equal(headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
        return responses[url.pathname]?.() ?? Response.json({}, { status: 404 });
    };
    return { fetch, paths, requests };
}

test("Console compatibility probes the canonical Playtesting readiness operation", async () => {
    const fixture = controlApiFixture();
    await verifyControlApiCompatibility(config, fixture.fetch);
    assert.deepEqual(fixture.paths, [
        contractOperationPath,
        providersOperationPath,
        providerModelsOperationPath,
        playtestingCapabilitiesOperationPath,
        playtestingReadinessOperationPath,
        evaluationsOperationPath
    ]);
    const capabilitiesProbe = fixture.requests.find(({ path }) => path === playtestingCapabilitiesOperationPath);
    assert.ok(capabilitiesProbe);
    assert.equal(capabilitiesProbe.method, "POST");
    assert.deepEqual(JSON.parse(capabilitiesProbe.body), { workspaceId: "autodev-dev-probe/not-configured" });
    const readinessProbe = fixture.requests.find(({ path }) => path === playtestingReadinessOperationPath);
    assert.ok(readinessProbe);
    assert.equal(readinessProbe.method, "GET");
    assert.equal(new URLSearchParams(readinessProbe.search).get("workspaceId"), "autodev-dev-probe/not-configured");
});

test("compatibility preflight requires the Incur operation data envelope", async () => {
    const fixture = controlApiFixture({
        [contractOperationPath]: () =>
            Response.json({
                schema: CONTROL_API_CONTRACT.schema,
                version: CONTROL_API_CONTRACT.version
            })
    });
    await assert.rejects(verifyControlApiCompatibility(config, fixture.fetch), /contract revision is missing or stale/u);
});

test("provider operations require the Incur response envelope", async () => {
    for (const [operationPath, body, expectedError] of [
        [
            providersOperationPath,
            { schema: "autodev-control-providers-v5", orchestratorTier: "balanced", quotaAxi: null, tiers: [], providers: [] },
            /current Providers v5 response contract is missing/u
        ],
        [
            providerModelsOperationPath,
            { schema: "autodev-control-provider-model-discovery-v2", source: "runtime-provider-discovery", providers: [] },
            /provider-model discovery response contract is missing/u
        ]
    ] as const) {
        const fixture = controlApiFixture({ [operationPath]: () => Response.json(body) });
        await assert.rejects(verifyControlApiCompatibility(config, fixture.fetch), expectedError);
    }
});

test("the capabilities operation's typed refusal of the unregistered probe workspace proves the current route", async () => {
    const workspaceNotFound = () =>
        Response.json(
            {
                ok: false,
                error: {
                    code: "autodev_control_playtesting_workspace_not_found",
                    message: "The requested workspace was not found."
                }
            },
            { status: 404 }
        );
    await verifyControlApiCompatibility(config, controlApiFixture({ [playtestingCapabilitiesOperationPath]: workspaceNotFound }).fetch);
    const unknownPath = () =>
        Response.json({ ok: false, error: { code: "autodev_control_playtesting_unknown_path", message: "Unknown." } }, { status: 404 });
    await assert.rejects(
        verifyControlApiCompatibility(config, controlApiFixture({ [playtestingCapabilitiesOperationPath]: unknownPath }).fetch),
        /Playtesting capabilities operation response is missing/u
    );
});

test("an unknown Playtesting readiness operation refuses Console startup", async () => {
    const fixture = controlApiFixture({
        [playtestingReadinessOperationPath]: () =>
            Response.json(
                {
                    ok: false,
                    error: {
                        code: "autodev_operation_failed",
                        message: "Unknown operation."
                    },
                    meta: { command: "playtesting.readDataReadiness", duration: "1ms" }
                },
                { status: 404 }
            )
    });
    await assert.rejects(verifyControlApiCompatibility(config, fixture.fetch), /Playtesting readiness operation response is missing/u);
});

test("startup wait retries transient Control API connection refusal until the router listens", async () => {
    const fixture = controlApiFixture();
    let attempts = 0;
    const delays: number[] = [];
    await verifyControlApiCompatibility(
        config,
        async (input, init) => {
            attempts += 1;
            if (attempts <= 2) {
                throw new TypeError("fetch failed: ECONNREFUSED");
            }
            return fixture.fetch(input, init);
        },
        {
            timeoutMs: 5000,
            retryDelayMs: 50,
            sleep: async (ms) => {
                delays.push(ms);
            }
        }
    );
    assert.equal(delays.length, 2);
    assert.deepEqual(fixture.paths, [
        contractOperationPath,
        providersOperationPath,
        providerModelsOperationPath,
        playtestingCapabilitiesOperationPath,
        playtestingReadinessOperationPath,
        evaluationsOperationPath
    ]);
});

test("an unavailable evaluations operation refuses Console startup", async () => {
    const fixture = controlApiFixture({
        [evaluationsOperationPath]: () =>
            Response.json(
                {
                    error: {
                        code: "autodev_control_evaluations_unavailable",
                        message: "Evaluation history is unavailable from the telemetry store."
                    }
                },
                { status: 503 }
            )
    });
    await assert.rejects(verifyControlApiCompatibility(config, fixture.fetch), /Evaluations operation returned HTTP 503/u);
});

test("a startup budget shorter than the probe budget still probes a serving Control API", async () => {
    const fixture = controlApiFixture();
    await verifyControlApiCompatibility(config, fixture.fetch, { timeoutMs: 500 });
    assert.equal(fixture.paths[0], contractOperationPath);
    assert.ok(fixture.paths.includes(providersOperationPath));
});

test("the startup wait reports the failure the Control API actually returned", async () => {
    const fixture = controlApiFixture({
        [providersOperationPath]: () =>
            Response.json(
                {
                    ok: false,
                    error: {
                        code: "autodev_operation_failed",
                        message: "Could not reach the XACPX Router socket."
                    }
                },
                { status: 500 }
            )
    });
    await assert.rejects(
        verifyControlApiCompatibility(config, fixture.fetch, {
            timeoutMs: 3000,
            retryDelayMs: 50,
            sleep: async (ms) => {
                await new Promise<void>((resolve) => {
                    setTimeout(resolve, ms);
                });
            }
        }),
        /the Providers endpoint returned HTTP 500/u
    );
});

test("startup wait does not retry authorization or contract mismatch errors", async () => {
    let calls = 0;
    await assert.rejects(
        verifyControlApiCompatibility(
            config,
            async () => {
                calls += 1;
                return Response.json({}, { status: 401 });
            },
            {
                timeoutMs: 5000,
                retryDelayMs: 10,
                sleep: async () => {
                    throw new Error("sleep must not be called on 401");
                }
            }
        ),
        /rejected the Console service credential/u
    );
    assert.equal(calls, 1);
});

test("readControlApiConfig reads exported, quoted, and default-expression values from console/.env.local", () => {
    const root = mkdtempSync(join(tmpdir(), "autodev-preflight-env-"));
    try {
        mkdirSync(join(root, "console"), { recursive: true });
        writeFileSync(
            join(root, "console", ".env.local"),
            [
                "# comment",
                'export AUTODEV_CONTROL_API_TOKEN="quoted-preflight-token"',
                "AUTODEV_CONTROL_API_BASE_URL=${AUTODEV_CONTROL_API_BASE_URL:-http://127.0.0.1:4299} # comment"
            ].join("\n") + "\n"
        );
        assert.deepEqual(readControlApiConfig(root, {}), {
            baseUrl: "http://127.0.0.1:4299",
            serviceToken: "quoted-preflight-token"
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
