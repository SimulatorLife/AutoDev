import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import {
    compareStrings,
    CONTROL_API_CONTRACT,
    CONTROL_API_CONTRACT_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    LOCAL_CONTROL_API_ACTOR
} from "@simulatorlife/autodev-core";
import { type CommandOutcome, type RunningCommand } from "@simulatorlife/autodev-data/subprocess";
import {
    type DevelopmentBackendDependencies,
    type DevelopmentCommandOptions,
    type DevelopmentCommandResult,
    type DevelopmentConsoleRunner,
    didEnsureModelRouter,
    ensureBackends,
    ensureConsolePortAvailable,
    ensureConsoleSecrets,
    launchDevelopmentConsole,
    readDevelopmentOpenLITUsageConfig,
    repositoryRoot
} from "@simulatorlife/autodev-runtime/cli/development";
import { isPortListening } from "@simulatorlife/autodev-runtime/platform/usage-stack";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "@simulatorlife/autodev-runtime/shared/short-temporary-directory";

import { readControlApiConfig, verifyControlApiCompatibility } from "../../runtime/src/shared/control-api-preflight.ts";
import { createScriptedAcpManager } from "../../runtime/tests/support/xacpx-ipc.ts";

interface RecordedCommand {
    command: string;
    args: readonly string[];
    options: DevelopmentCommandOptions;
}

function createFakeDependencies(overrides: Partial<DevelopmentBackendDependencies> = {}): {
    dependencies: DevelopmentBackendDependencies;
    commands: RecordedCommand[];
    loggedMessages: string[];
    sleptDurations: number[];
} {
    const commands: RecordedCommand[] = [];
    const loggedMessages: string[] = [];
    const sleptDurations: number[] = [];

    const dependencies: DevelopmentBackendDependencies = {
        platform: process.platform,
        repoRoot: "/mock/repo",
        runCommand: (command, arguments_, options): DevelopmentCommandResult => {
            commands.push({ command, args: arguments_, options });
            return { status: 0 };
        },
        isPortListening: async () => true,
        isOpenlitHttpReady: async () => true,
        openlitUsageConfig: () => ({
            baseUrl: "http://127.0.0.1:3000",
            serviceToken: "test-usage-token"
        }),
        sleep: async (milliseconds) => {
            sleptDurations.push(milliseconds);
        },
        writeLine: (message) => {
            loggedMessages.push(message);
        },
        ...overrides
    };

    return { dependencies, commands, loggedMessages, sleptDurations };
}

/**
A Providers v5 body the preflight's schema accepts, listing these providers.
The probe reads only their ids; every other field is the smallest valid one.
*/
function providersResponseBody(...ids: string[]) {
    const status = {
        convergence: "converged",
        desiredGeneration: "gen-1",
        observedGeneration: "gen-1",
        lastApplyAt: null,
        lastObservationAt: null,
        lastError: null,
        explanation: "Converged."
    };
    const role = { priority: 1, model: null, mutable: true, convergence: status };
    return {
        schema: "autodev-control-providers-v5",
        orchestratorTier: "balanced",
        quotaAxi: null,
        tiers: [],
        providers: ids.map((id) => ({
            id,
            links: { usage: null, documentation: null },
            credential: { envKey: null, configured: false },
            disabled: false,
            roles: { orchestrator: role, subagent: role },
            agentLimits: { perSession: null, acrossSessions: null },
            agentModels: [],
            models: [],
            priorities: [],
            orchestratorReasoningEffort: "medium",
            health: null,
            reconciliation: { status, history: [] }
        }))
    };
}

test("Console development uses only the backend-validated root entrypoint", () => {
    const rootPackage = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8"));
    const consolePackage = JSON.parse(readFileSync(join(repositoryRoot, "console/package.json"), "utf8"));
    assert.equal(rootPackage.scripts.dev, "node runtime/src/cli/development.ts");
    assert.equal(rootPackage.scripts["dev:console"], undefined);
    assert.equal(consolePackage.scripts.dev, undefined);
    assert.equal(consolePackage.scripts["dev:next"], "next dev -p ${AUTODEV_CONSOLE_PORT:-3300}");
});

test("dev Control API config resolves the generated local default and explicit overrides", () => {
    const temporaryDirectory = mkdtempSync(join(tmpdir(), "autodev-dev-control-api-"));
    const consoleDirectory = join(temporaryDirectory, "console");
    mkdirSync(consoleDirectory, { recursive: true });
    writeFileSync(
        join(consoleDirectory, ".env.local"),
        ["AUTODEV_CONTROL_API_TOKEN=console-token", "AUTODEV_CONTROL_API_BASE_URL=${AUTODEV_CONTROL_API_BASE_URL:-http://127.0.0.1:4101}"].join("\n")
    );
    try {
        assert.deepEqual(readControlApiConfig(temporaryDirectory, {}), {
            baseUrl: "http://127.0.0.1:4101",
            serviceToken: "console-token"
        });
        writeFileSync(
            join(consoleDirectory, ".env.local"),
            ['AUTODEV_CONTROL_API_TOKEN="console-token"', 'AUTODEV_CONTROL_API_BASE_URL="https://control.example.test/"'].join("\n")
        );
        assert.deepEqual(readControlApiConfig(temporaryDirectory, {}), {
            baseUrl: "https://control.example.test",
            serviceToken: "console-token"
        });
        assert.deepEqual(
            readControlApiConfig(temporaryDirectory, {
                AUTODEV_CONTROL_API_TOKEN: "process-token",
                AUTODEV_CONTROL_API_BASE_URL: "https://control.example.test/"
            }),
            {
                baseUrl: "https://control.example.test",
                serviceToken: "process-token"
            }
        );
    } finally {
        rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

test("dev Control API probe accepts the current provider, model-discovery, and Playtesting contracts", async () => {
    const requests: Array<{ url: string; headers: Headers }> = [];
    const responses = [
        Response.json({
            ok: true,
            data: {
                schema: CONTROL_API_CONTRACT.schema,
                version: CONTROL_API_CONTRACT.version
            }
        }),
        Response.json({ ok: true, data: providersResponseBody("copilot") }),
        Response.json({
            ok: true,
            data: {
                schema: "autodev-control-provider-model-discovery-v2",
                source: "runtime-provider-discovery",
                providers: [
                    {
                        provider: "copilot",
                        discovery: {
                            status: "unavailable",
                            source: null,
                            lastAttemptAt: null,
                            reason: "No model listing is configured."
                        }
                    }
                ]
            }
        }),
        Response.json({
            ok: true,
            data: {
                schema: "autodev-control-playtesting-capabilities-v3",
                workspaceId: "autodev-dev-probe/not-configured",
                modeReadiness: {
                    "adapter-accelerated": { status: "ready", reasons: [] },
                    "autonomous-visual": {
                        status: "unavailable",
                        reasons: [
                            {
                                code: "visual-driver-unavailable",
                                label: "Visual driver unavailable",
                                message: "Runtime does not yet have the isolated browser gameplay driver.",
                                severity: "unavailable"
                            }
                        ],
                        targetStore: "available",
                        targets: []
                    },
                    "scripted-regression": {
                        status: "unavailable",
                        reasons: [
                            {
                                code: "scripted-regression-unavailable",
                                label: "Scripted regression unavailable",
                                message: "Runtime does not yet have the approved scripted-regression launch path.",
                                severity: "unavailable"
                            }
                        ]
                    }
                }
            }
        }),
        Response.json({
            ok: true,
            data: {
                schema: CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
                workspaceId: "autodev-dev-probe/not-configured",
                status: "ready"
            }
        }),
        Response.json({
            ok: true,
            data: {
                schema: "autodev-control-evaluations-v1",
                source: "openlit_evaluation",
                readOnly: true,
                totalEvaluations: 0,
                truncated: false,
                evaluations: []
            }
        })
    ];
    const fetchImpl: typeof fetch = async (input, init) => {
        requests.push({ url: String(input), headers: new Headers(init?.headers) });
        const response = responses.shift();
        assert.ok(response, "probe must make only the six expected GET requests");
        return response;
    };

    await verifyControlApiCompatibility({ baseUrl: "http://127.0.0.1:4101", serviceToken: "never-log-this" }, fetchImpl);

    assert.equal(requests.length, 6);
    assert.equal(requests[0]?.url, `http://127.0.0.1:4101${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONTRACT_OPERATION_NAME}`);
    assert.equal(requests[1]?.url, `http://127.0.0.1:4101${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`);
    assert.equal(requests[2]?.url, `http://127.0.0.1:4101${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDER_MODELS_OPERATION_NAME}`);
    assert.match(requests[3]?.url ?? "", /\/control\/operations\/playtesting\/capabilities$/u);
    assert.match(requests[4]?.url ?? "", /\/control\/operations\/playtesting\/readDataReadiness\?/u);
    assert.equal(requests[5]?.url, `http://127.0.0.1:4101${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`);
    assert.equal(requests[0]?.headers.get("authorization"), "Bearer never-log-this");
    assert.equal(requests[0]?.headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
});

test("dev Control API probe rejects a Runtime without the current contract handshake", async () => {
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        requests.push(url);
        if (url.endsWith(`${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONTRACT_OPERATION_NAME}`)) {
            return Response.json({ error: { code: "autodev_control_api_unknown_path" } }, { status: 404 });
        }
        if (url.endsWith(`${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`)) {
            return Response.json({ ok: true, data: providersResponseBody("copilot") });
        }
        return Response.json({
            schema: "autodev-control-playtesting-capabilities-v2",
            workspaceId: "autodev-dev-probe/not-configured",
            modeReadiness: {
                "adapter-accelerated": { status: "ready", reasons: [] },
                "autonomous-visual": {
                    status: "unavailable",
                    reasons: [
                        {
                            code: "visual-driver-unavailable",
                            label: "Visual driver unavailable",
                            message: "Runtime does not yet have the isolated browser gameplay driver.",
                            severity: "unavailable"
                        }
                    ],
                    targetStore: "available",
                    targets: []
                },
                "scripted-regression": {
                    status: "unavailable",
                    reasons: [
                        {
                            code: "scripted-regression-unavailable",
                            label: "Scripted regression unavailable",
                            message: "Runtime does not yet have the approved scripted-regression launch path.",
                            severity: "unavailable"
                        }
                    ]
                }
            }
        });
    };

    await assert.rejects(
        verifyControlApiCompatibility({ baseUrl: "http://127.0.0.1:4101", serviceToken: "never-log-this" }, fetchImpl),
        (error: Error) => {
            assert.match(error.message, /contract endpoint returned HTTP 404/u);
            assert.doesNotMatch(error.message, /never-log-this/u);
            return true;
        }
    );
    assert.deepEqual(requests, [`http://127.0.0.1:4101${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONTRACT_OPERATION_NAME}`]);
});

test("dev Control API probe names a missing contract endpoint without exposing credentials", async () => {
    await assert.rejects(
        verifyControlApiCompatibility({ baseUrl: "http://127.0.0.1:4101", serviceToken: "probe-token" }, async () =>
            Response.json({ error: { code: "autodev_control_api_unknown_path" } }, { status: 404 })
        ),
        (error: Error) => {
            assert.match(error.message, /contract endpoint returned HTTP 404/u);
            assert.match(error.message, new RegExp(`version ${String(CONTROL_API_CONTRACT.version)}`, "u"));
            assert.match(error.message, /pnpm run install:autodev/u);
            assert.doesNotMatch(error.message, /probe-token/u);
            return true;
        }
    );
});

test("dev Control API probe rejects an older published compatibility revision", async () => {
    await assert.rejects(
        verifyControlApiCompatibility({ baseUrl: "http://127.0.0.1:4101", serviceToken: "probe-token" }, async () =>
            Response.json({
                ok: true,
                data: { schema: CONTROL_API_CONTRACT.schema, version: CONTROL_API_CONTRACT.version - 1 }
            })
        ),
        (error: Error) => {
            assert.match(error.message, /Control API contract revision is missing or stale/u);
            assert.doesNotMatch(error.message, /probe-token/u);
            return true;
        }
    );
});

test("dev Control API probe rejects an incomplete Providers v5 response", async () => {
    let requestCount = 0;
    const fetchImpl: typeof fetch = async () => {
        requestCount += 1;
        if (requestCount === 1) {
            return Response.json({ ok: true, data: CONTROL_API_CONTRACT });
        }
        return Response.json({
            ok: true,
            data: {
                // A provider row without the fields the v5 contract requires.
                schema: "autodev-control-providers-v5",
                quotaAxi: null,
                providers: [{ id: "codex" }]
            }
        });
    };

    await assert.rejects(
        verifyControlApiCompatibility({ baseUrl: "http://127.0.0.1:4101", serviceToken: "probe-token" }, fetchImpl),
        (error: Error) => {
            assert.match(error.message, /current Providers v5 response contract is missing/u);
            assert.doesNotMatch(error.message, /probe-token/u);
            return true;
        }
    );
    assert.equal(requestCount, 2);
});

test("dev Control API probe blocks a Runtime missing model-discovery states", async () => {
    let requestCount = 0;
    const fetchImpl: typeof fetch = async () => {
        requestCount += 1;
        if (requestCount === 1) {
            return Response.json({ ok: true, data: CONTROL_API_CONTRACT });
        }
        if (requestCount === 2) {
            return Response.json({ ok: true, data: providersResponseBody("copilot") });
        }
        return Response.json({ error: { code: "autodev_control_api_unknown_path" } }, { status: 404 });
    };

    await assert.rejects(
        verifyControlApiCompatibility({ baseUrl: "http://127.0.0.1:4101", serviceToken: "probe-token" }, fetchImpl),
        (error: Error) => {
            assert.match(error.message, /provider-model discovery response contract is missing/u);
            assert.doesNotMatch(error.message, /probe-token/u);
            return true;
        }
    );
    assert.equal(requestCount, 3);
});

test("dev OpenLIT Usage config resolves the server credential and URL", () => {
    const temporaryDirectory = mkdtempSync(join(tmpdir(), "autodev-dev-usage-config-"));
    const consoleDirectory = join(temporaryDirectory, "console");
    mkdirSync(consoleDirectory, { recursive: true });
    writeFileSync(
        join(consoleDirectory, ".env.local"),
        ["AUTODEV_OPENLIT_USAGE_TOKEN=file-token", "AUTODEV_OPENLIT_USAGE_URL=${AUTODEV_OPENLIT_USAGE_URL:-http://127.0.0.1:3000}"].join("\n")
    );
    try {
        assert.deepEqual(readDevelopmentOpenLITUsageConfig(temporaryDirectory, {}), {
            baseUrl: "http://127.0.0.1:3000",
            serviceToken: "file-token"
        });
        assert.deepEqual(
            readDevelopmentOpenLITUsageConfig(temporaryDirectory, {
                AUTODEV_OPENLIT_USAGE_TOKEN: "env-token",
                AUTODEV_OPENLIT_USAGE_URL: "https://usage.example.test/"
            }),
            {
                baseUrl: "https://usage.example.test",
                serviceToken: "env-token"
            }
        );
    } finally {
        rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

test("dev Control API probe rejects a Runtime that does not register Playtesting", async () => {
    const responses = [
        Response.json({ ok: true, data: CONTROL_API_CONTRACT }),
        Response.json({ ok: true, data: providersResponseBody("copilot") }),
        Response.json({
            ok: true,
            data: {
                schema: "autodev-control-provider-model-discovery-v2",
                source: "runtime-provider-discovery",
                providers: [
                    {
                        provider: "copilot",
                        discovery: {
                            status: "unavailable",
                            source: null,
                            lastAttemptAt: null,
                            reason: "No model listing is configured."
                        }
                    }
                ]
            }
        }),
        Response.json({ error: { code: "autodev_control_api_unknown_path" } }, { status: 404 })
    ];
    const fetchImpl: typeof fetch = async () => {
        const response = responses.shift();
        assert.ok(response);
        return response;
    };

    await assert.rejects(
        verifyControlApiCompatibility({ baseUrl: "http://127.0.0.1:4101", serviceToken: "probe-token" }, fetchImpl),
        /current Playtesting capabilities operation response is missing/u
    );
});

test("dev Control API probe passes against the in-tree authenticated listener", async () => {
    const previous = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS,
        clickhouseUrl: process.env.CLICKHOUSE_URL,
        xacpxSocket: process.env.XACPX_ORCHESTRATION_SOCKET
    };
    const serviceToken = "dev-control-api-integration-test-token-0123456789";
    process.env.AUTODEV_CONTROL_API_TOKEN = serviceToken;
    process.env.AUTODEV_CONTROL_VIEWERS = "";
    process.env.AUTODEV_CONTROL_OPERATORS = "";
    // The compatibility probe refuses a Control API whose evaluations route
    // cannot answer, so the telemetry store behind that route has to answer
    // too. A stub store keeps the probe measured against the Control API
    // instead of against whether a telemetry stack happens to be running.
    const telemetry = createHttpServer((request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        // ClickHouse answers a count with one row and a read with the rows
        // themselves; an empty table is one counted row and no evaluation rows.
        const decodedUrl = decodeURIComponent(request.url ?? "");
        response.end(decodedUrl.includes("COUNT(*)") ? '{"total":"0"}\n' : "");
    });
    telemetry.listen(0, "127.0.0.1");
    await once(telemetry, "listening");
    const telemetryAddress = telemetry.address();
    assert.ok(telemetryAddress && typeof telemetryAddress !== "string");
    process.env.CLICKHOUSE_URL = `http://127.0.0.1:${telemetryAddress.port}`;
    const socketDirectory = createShortTemporaryDirectory("dev-ctrl-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = join(socketDirectory, `xacpx-${randomUUID().slice(0, 8)}.sock`);
    let orchestration: { close: () => Promise<void> } | undefined;
    let server: Server | undefined;
    try {
        const [
            { createControlApiServer },
            { startXacpxOrchestrationIpcServer },
            { readControlApiProviderCatalogSnapshot },
            { readControlApiModelCatalog }
        ] = await Promise.all([
            import("@simulatorlife/autodev-runtime/router/server-api"),
            import("@simulatorlife/autodev-runtime/xacpx/orchestration-ipc"),
            import("../../runtime/src/control-api/provider-catalog.ts"),
            import("../../runtime/src/control-api/model-catalog.ts")
        ]);
        orchestration = await startXacpxOrchestrationIpcServer({
            socketPath,
            repositoryRoot,
            discoveryOnly: true,
            manager: createScriptedAcpManager(async () => "unused"),
            // The stand-in carries the same catalogue readers the Router's own
            // orchestration server is started with, so the Control API's
            // Providers read is answered by the catalogue the Runtime owns.
            readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
            readModelCatalog: readControlApiModelCatalog
        });
        process.env.XACPX_ORCHESTRATION_SOCKET = socketPath;
        server = createControlApiServer();
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        await verifyControlApiCompatibility(
            {
                baseUrl: `http://127.0.0.1:${address.port}`,
                serviceToken
            },
            undefined
        );
    } finally {
        if (server?.listening) {
            const closed = once(server, "close");
            server.close();
            await closed;
        }
        if (orchestration) await orchestration.close();
        rmSync(socketDirectory, { recursive: true, force: true });
        const telemetryClosed = once(telemetry, "close");
        telemetry.close();
        await telemetryClosed;
        const previousEnvironmentValues = {
            AUTODEV_CONTROL_API_TOKEN: previous.token,
            AUTODEV_CONTROL_VIEWERS: previous.viewers,
            AUTODEV_CONTROL_OPERATORS: previous.operators,
            CLICKHOUSE_URL: previous.clickhouseUrl,
            XACPX_ORCHESTRATION_SOCKET: previous.xacpxSocket
        };
        for (const [name, value] of Object.entries(previousEnvironmentValues)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
});

test("OpenLIT reconciliation fingerprints mounted config for service restarts", () => {
    const compose = readFileSync(join(repositoryRoot, "config", "openlit", "docker-compose.yml"), "utf8");
    const runner = readFileSync(join(repositoryRoot, "scripts", "openlit", "up.sh"), "utf8");
    const [clickhouseService, openlitService = ""] = compose.split("  openlit:", 2);

    assert.match(runner, /AUTODEV_OPENLIT_CLICKHOUSE_CONFIG_HASH=.*fingerprint_files/u);
    assert.match(runner, /AUTODEV_OPENLIT_OTEL_CONFIG_HASH=.*fingerprint_files/u);
    assert.match(runner, /clickhouse-config\.xml[\s\S]*clickhouse-init\.sh/u);
    assert.match(runner, /otel-collector-config\.yaml/u);
    assert.match(clickhouseService ?? "", /io\.autodev\.openlit\.clickhouse-config-sha256: \$\{AUTODEV_OPENLIT_CLICKHOUSE_CONFIG_HASH/u);
    assert.match(openlitService, /io\.autodev\.openlit\.collector-config-sha256: \$\{AUTODEV_OPENLIT_OTEL_CONFIG_HASH/u);
    assert.match(runner, /Verifying the deployed AutoDev Usage response contract[\s\S]*verify-deployed-usage\.ts/u);
    assert.match(runner, /CONSOLE_USAGE_TOKEN_OVERRIDE=/u);
    assert.match(runner, /AUTODEV_OPENLIT_USAGE_TOKEN=.*CONSOLE_USAGE_TOKEN_OVERRIDE/u);
});

test("isPortListening resolves false on closed port and true on listening port", async () => {
    const closed = await isPortListening(59_981, "127.0.0.1", 100);
    assert.equal(closed, false);

    const server = createServer();
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const openPort = address.port;

    const listening = await isPortListening(openPort, "127.0.0.1", 200);
    assert.equal(listening, true);

    await new Promise<void>((resolve) => {
        server.close(() => resolve());
    });
});

test("ensureConsoleSecrets synchronizes only a temporary Console environment", () => {
    const temporaryDirectory = mkdtempSync(join(tmpdir(), "autodev-dev-secrets-"));
    const consoleDirectory = join(temporaryDirectory, "console");
    const scriptsDirectory = join(temporaryDirectory, "scripts", "openlit");
    mkdirSync(consoleDirectory, { recursive: true });
    mkdirSync(scriptsDirectory, { recursive: true });
    const consoleEnvironment = join(consoleDirectory, ".env.local");
    const scriptPath = join(scriptsDirectory, "bootstrap-secrets.sh");
    writeFileSync(
        scriptPath,
        `#!/bin/sh\ncat > "${consoleEnvironment}" << 'EOF'\nAUTODEV_CONTROL_API_TOKEN=synced-token\nAUTODEV_OPENLIT_USAGE_TOKEN=synced-usage\nEOF\n`,
        { mode: 0o755 }
    );
    writeFileSync(consoleEnvironment, "AUTODEV_CONTROL_API_TOKEN=stale-token\nAUTODEV_OPENLIT_USAGE_TOKEN=stale-usage\n");
    const secretDirectory = mkdtempSync(join(tmpdir(), "autodev-dev-canon-"));
    const secretFile = join(secretDirectory, "openlit-secrets.env");
    writeFileSync(
        secretFile,
        "AUTODEV_CONTROL_API_TOKEN=synced-token\nAUTODEV_OPENLIT_USAGE_TOKEN=synced-usage\nAUTODEV_PLAYTEST_CONTROL_API_TOKEN=" +
            "a".repeat(64) +
            "\n"
    );
    const previousSecretFile = process.env.AUTODEV_OPENLIT_SECRET_FILE;
    process.env.AUTODEV_OPENLIT_SECRET_FILE = secretFile;
    try {
        ensureConsoleSecrets(temporaryDirectory);
        const synchronized = readFileSync(consoleEnvironment, "utf8");
        assert.match(synchronized, /AUTODEV_CONTROL_API_TOKEN=synced-token/u);
        assert.match(synchronized, /AUTODEV_OPENLIT_USAGE_TOKEN=synced-usage/u);
        assert.doesNotMatch(
            synchronized,
            /AUTODEV_PLAYTEST_CONTROL_API_TOKEN/u,
            "Console env must never receive the Playtest-only runner credential"
        );
    } finally {
        if (previousSecretFile === undefined) {
            delete process.env.AUTODEV_OPENLIT_SECRET_FILE;
        } else {
            process.env.AUTODEV_OPENLIT_SECRET_FILE = previousSecretFile;
        }
        rmSync(temporaryDirectory, { recursive: true, force: true });
        rmSync(secretDirectory, { recursive: true, force: true });
    }
});

test("already-ready services still reconcile the current image and config", async () => {
    const { dependencies, commands, loggedMessages } = createFakeDependencies({
        isPortListening: async (port) => {
            return port === 8123 || port === 4100;
        },
        isOpenlitHttpReady: async () => true
    });

    const result = await ensureBackends(dependencies);

    assert.equal(result.telemetryActive, true);
    assert.equal(result.routerActive, true);
    assert.equal(commands.length, 2, "Docker readiness and the idempotent Compose reconciliation still run");
    assert.deepEqual(commands[0]?.args, ["info"]);
    assert.deepEqual(commands[1]?.args, ["/mock/repo/scripts/openlit/up.sh"]);
    assert.equal(commands[1]?.options.env?.AUTODEV_OPENLIT_USAGE_URL, "http://127.0.0.1:3000");
    assert.equal(commands[1]?.options.env?.AUTODEV_OPENLIT_USAGE_TOKEN, "test-usage-token");
    assert.ok(loggedMessages.some((message) => message.includes("Reconciling the OpenLIT")));
    assert.ok(loggedMessages.some((message) => message.includes("OpenLIT Usage v6 and ClickHouse are ready")));
});

test("macOS opens Docker when daemon is absent and then starts OpenLIT", async () => {
    let dockerProbeCount = 0;
    let isUpScriptRan = false;

    const { dependencies, commands } = createFakeDependencies({
        platform: "darwin",
        repoRoot: "/mock/repo",
        runCommand: (command, arguments_, options): DevelopmentCommandResult => {
            commands.push({ command, args: arguments_, options });
            if (command === "docker" && arguments_[0] === "info") {
                dockerProbeCount += 1;
                // First probe fails (daemon absent); second probe (during wait) succeeds.
                return { status: dockerProbeCount === 1 ? 1 : 0 };
            }
            if (command === "open" && arguments_[0] === "-a" && arguments_[1] === "Docker") {
                return { status: 0 };
            }
            if (command === "bash" && arguments_[0]?.endsWith("scripts/openlit/up.sh")) {
                isUpScriptRan = true;
                return { status: 0 };
            }
            return { status: 0 };
        },
        isPortListening: async (port) => {
            if (port === 8123) {
                // ClickHouse ready only after up.sh ran
                return isUpScriptRan;
            }
            return port === 4100;
        },
        isOpenlitHttpReady: async () => isUpScriptRan
    });

    const result = await ensureBackends(dependencies);

    assert.equal(result.telemetryActive, true);
    assert.equal(result.routerActive, true);

    // Verify command sequence:
    // 1. docker info (failed)
    // 2. open -a Docker
    // 3. docker info (succeeded)
    // 4. bash .../scripts/openlit/up.sh
    assert.equal(commands.length, 4);
    assert.equal(commands[0]?.command, "docker");
    assert.deepEqual(commands[0]?.args, ["info"]);

    assert.equal(commands[1]?.command, "open");
    assert.deepEqual(commands[1]?.args, ["-a", "Docker"]);
    // open(1) hands its environment to Docker Desktop, so the launch carries
    // only the login-session identity -- never the caller's toolchain
    // environment or the Usage service token.
    const desktopEnvironment = commands[1]?.options.env ?? {};
    assert.deepEqual(
        Object.keys(desktopEnvironment).sort(compareStrings),
        ["HOME", "LOGNAME", "PATH", "USER"].filter((name) => name === "PATH" || (Object.hasOwn(process.env, name) && process.env[name] !== ""))
    );
    assert.equal(desktopEnvironment.PATH, "/usr/bin:/bin:/usr/sbin:/sbin");
    assert.equal(desktopEnvironment.HOME, process.env.HOME);

    assert.equal(commands[2]?.command, "docker");
    assert.deepEqual(commands[2]?.args, ["info"]);

    assert.equal(commands[3]?.command, "bash");
    assert.deepEqual(commands[3]?.args, ["/mock/repo/scripts/openlit/up.sh"]);
});

test("other platform without Docker fails before running up", async () => {
    const { dependencies, commands } = createFakeDependencies({
        platform: "linux",
        runCommand: (command, arguments_, options): DevelopmentCommandResult => {
            commands.push({ command, args: arguments_, options });
            if (command === "docker" && arguments_[0] === "info") {
                return { status: 1 };
            }
            return { status: 0 };
        },
        isPortListening: async () => false,
        isOpenlitHttpReady: async () => false
    });

    await assert.rejects(
        async () => {
            await ensureBackends(dependencies);
        },
        (error: Error) => {
            assert.match(error.message, /Docker Engine is required for OpenLIT Usage/);
            return true;
        }
    );

    assert.equal(commands.length, 1, "Only docker info should have been called");
    assert.equal(commands[0]?.command, "docker");
    assert.equal(
        commands.some((command) => command.command === "open" || command.args.some((argument) => argument.includes("up.sh"))),
        false,
        "Must not launch Docker Desktop or run up.sh on non-macOS platform"
    );
});

test("startup script failure propagates", async () => {
    const { dependencies, commands } = createFakeDependencies({
        platform: "darwin",
        repoRoot: "/mock/repo",
        runCommand: (command, arguments_, options): DevelopmentCommandResult => {
            commands.push({ command, args: arguments_, options });
            if (command === "docker" && arguments_[0] === "info") {
                return { status: 0 };
            }
            if (command === "bash" && arguments_[0]?.endsWith("scripts/openlit/up.sh")) {
                return {
                    status: 1,
                    error: new Error("Container build error")
                };
            }
            return { status: 0 };
        },
        isPortListening: async () => false,
        isOpenlitHttpReady: async () => false
    });

    await assert.rejects(
        async () => {
            await ensureBackends(dependencies);
        },
        (error: Error) => {
            assert.match(error.message, /OpenLIT startup failed: Container build error/);
            return true;
        }
    );
});

test("successful startup waits for ClickHouse and HTTP readiness", async () => {
    let isUpScriptRan = false;
    let postUpPolls = 0;

    const { dependencies, commands, sleptDurations } = createFakeDependencies({
        platform: "darwin",
        repoRoot: "/mock/repo",
        runCommand: (command, arguments_, options): DevelopmentCommandResult => {
            commands.push({ command, args: arguments_, options });
            if (command === "bash" && arguments_[0]?.endsWith("scripts/openlit/up.sh")) {
                isUpScriptRan = true;
            }
            return { status: 0 };
        },
        isPortListening: async (port) => {
            if (port === 8123) {
                // ClickHouse becomes ready once up.sh has run
                return isUpScriptRan;
            }
            if (port === 4100) return false;
            return false;
        },
        isOpenlitHttpReady: async () => {
            if (!isUpScriptRan) return false;
            postUpPolls += 1;
            // First poll in waitForOpenlitStack returns false (triggering sleep), subsequent poll returns true
            return postUpPolls >= 2;
        }
    });

    const result = await ensureBackends(dependencies);

    assert.equal(result.telemetryActive, true);
    assert.equal(result.routerActive, false);
    assert.ok(sleptDurations.length > 0, "Must sleep while polling for service readiness");
    assert.ok(postUpPolls >= 2, "Must verify OpenLIT HTTP readiness through polling");
    assert.ok(commands.some((command) => command.command === "bash" && command.args.some((argument) => argument.includes("up.sh"))));
});

test("didEnsureModelRouter recognizes already-active router without restarting", async () => {
    const commands: RecordedCommand[] = [];
    const loggedMessages: string[] = [];
    const ready = await didEnsureModelRouter({
        repoRoot: "/mock/repo",
        isPortListening: async (port) => port === 4100 || port === 4101,
        runCommand: (command, arguments_, options) => {
            commands.push({ command, args: arguments_, options });
            return { status: 0 };
        },
        sleep: async () => {},
        writeLine: (message) => {
            loggedMessages.push(message);
        },
        platform: "darwin"
    });

    assert.equal(ready, true);
    assert.equal(commands.length, 0, "Must not execute commands if already active");
    assert.ok(loggedMessages.some((message) => message.includes("AutoDev Model Router is active (ports 4100, 4101)")));
});

test("didEnsureModelRouter materializes runtime and kickstarts launchd service when ports are closed", async () => {
    const commands: RecordedCommand[] = [];
    const loggedMessages: string[] = [];
    let pollCount = 0;

    const ready = await didEnsureModelRouter({
        repoRoot: "/mock/repo",
        isPortListening: async (port) => {
            return pollCount >= 2 && (port === 4100 || port === 4101);
        },
        runCommand: (command, arguments_, options) => {
            commands.push({ command, args: arguments_, options });
            // When launchctl print is called, return 0 (indicating loaded in launchd)
            if (command === "launchctl" && arguments_[0] === "print") {
                return { status: 0 };
            }
            return { status: 0 };
        },
        sleep: async () => {
            pollCount += 1;
        },
        writeLine: (message) => {
            loggedMessages.push(message);
        },
        platform: "darwin"
    });

    assert.equal(ready, true);
    assert.ok(commands.length >= 3, "Must materialize, check launchctl, and kickstart");
    assert.equal(commands[0]?.command, "node");
    assert.ok(commands[0]?.args.some((argument) => argument.includes("--materialize-only")));
    assert.equal(commands[1]?.command, "launchctl");
    assert.equal(commands[1]?.args[0], "print");
    assert.equal(commands[2]?.command, "launchctl");
    assert.equal(commands[2]?.args[0], "kickstart");
    assert.ok(loggedMessages.some((message) => message.includes("AutoDev Model Router is ready (ports 4100, 4101)")));
});

test("didEnsureModelRouter restarts router when forceRestart is true even if ports are listening", async () => {
    const commands: RecordedCommand[] = [];
    const loggedMessages: string[] = [];

    const ready = await didEnsureModelRouter({
        repoRoot: "/mock/repo",
        forceRestart: true,
        isPortListening: async (port) => port === 4100 || port === 4101,
        runCommand: (command, arguments_, options) => {
            commands.push({ command, args: arguments_, options });
            if (command === "launchctl" && arguments_[0] === "print") {
                return { status: 0 };
            }
            return { status: 0 };
        },
        sleep: async () => {},
        writeLine: (message) => {
            loggedMessages.push(message);
        },
        platform: "darwin"
    });

    assert.equal(ready, true);
    assert.ok(commands.length >= 3, "Must materialize and kickstart despite ports listening");
    assert.equal(commands[0]?.command, "node");
    assert.ok(commands[0]?.args.some((argument) => argument.includes("--materialize-only")));
    assert.equal(commands[1]?.command, "launchctl");
    assert.equal(commands[1]?.args[0], "print");
    assert.equal(commands[2]?.command, "launchctl");
    assert.equal(commands[2]?.args[0], "kickstart");
    assert.ok(loggedMessages.some((message) => message.includes("Reconciling AutoDev Model Router integration and restarting...")));
});

test("ensureConsolePortAvailable does nothing when port is free", async () => {
    const commands: RecordedCommand[] = [];
    await ensureConsolePortAvailable({
        port: 3300,
        overrides: {
            isPortListening: async () => false,
            runCommand: (command, arguments_, options) => {
                commands.push({ command, args: arguments_, options });
                return { status: 0 };
            },
            sleep: async () => {},
            writeLine: () => {},
            platform: "darwin",
            repoRoot: "/mock/repo"
        }
    });

    assert.equal(commands.length, 0);
});

test("ensureConsolePortAvailable stops conflicting launchd console service when occupied", async () => {
    const commands: RecordedCommand[] = [];
    const loggedMessages: string[] = [];
    let isListening = true;

    await ensureConsolePortAvailable({
        port: 3300,
        overrides: {
            isPortListening: async () => isListening,
            runCommand: (command, arguments_, options) => {
                commands.push({ command, args: arguments_, options });
                if (command === "launchctl" && arguments_[0] === "print") {
                    return { status: 0 };
                }
                if (command === "launchctl" && arguments_[0] === "bootout") {
                    isListening = false;
                    return { status: 0 };
                }
                return { status: 0 };
            },
            sleep: async () => {},
            writeLine: (message) => {
                loggedMessages.push(message);
            },
            platform: "darwin",
            repoRoot: "/mock/repo"
        }
    });

    assert.equal(commands.length, 2);
    assert.equal(commands[0]?.command, "launchctl");
    assert.equal(commands[0]?.args[0], "print");
    assert.equal(commands[1]?.command, "launchctl");
    assert.equal(commands[1]?.args[0], "bootout");
    assert.ok(loggedMessages.some((message) => message.includes("Stopping conflicting LaunchAgent com.codex.autodev-console")));
    assert.ok(loggedMessages.some((message) => message.includes("Port 3300 is now available")));
});

test("launchDevelopmentConsole propagates exit status, start failures, and signal termination", async () => {
    const invocations: Array<{ file: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
    const logged: string[] = [];
    const errors: string[] = [];
    const exitCodes: number[] = [];
    const reRaisedSignals: NodeJS.Signals[] = [];

    const makeStartCommand =
        (outcome: CommandOutcome): DevelopmentConsoleRunner =>
        (file, arguments_, options) => {
            invocations.push({ file, args: arguments_, cwd: options.cwd, env: options.env });
            return {
                kill: () => true,
                wait: async () => outcome
            };
        };

    await launchDevelopmentConsole({
        consolePort: 3456,
        extraArguments: ["--turbo"],
        overrides: {
            repoRoot: "/mock/repo",
            startCommand: makeStartCommand({ status: 7, stdout: "", stderr: "" }),
            writeLine: (message) => {
                logged.push(message);
            },
            writeErrorLine: (message) => {
                errors.push(message);
            },
            setExitCode: (code) => {
                exitCodes.push(code);
            },
            forwardProcessSignal: (signal) => {
                reRaisedSignals.push(signal);
            }
        }
    });

    assert.equal(invocations[0]?.file, process.execPath);
    assert.deepEqual(invocations[0]?.args, [
        join("/mock/repo", "console", "node_modules", "next", "dist", "bin", "next"),
        "dev",
        "-p",
        "3456",
        "-H",
        "127.0.0.1",
        "--turbo"
    ]);
    assert.equal(invocations[0]?.cwd, join("/mock/repo", "console"));
    assert.equal(invocations[0]?.env.AUTODEV_CONSOLE_PORT, "3456");
    assert.equal(invocations[0]?.env.PATH?.split(delimiter)[0], join("/mock/repo", "console", "node_modules", ".bin"));
    assert.deepEqual(exitCodes, [7]);
    assert.equal(errors.length, 0);
    assert.equal(reRaisedSignals.length, 0);
    assert.ok(logged.some((message) => message.includes("http://localhost:3456")));

    await launchDevelopmentConsole({
        consolePort: 3456,
        overrides: {
            repoRoot: "/mock/repo",
            startCommand: makeStartCommand({
                status: null,
                failure: "start",
                error: new Error("spawn next ENOENT"),
                stdout: "",
                stderr: ""
            }),
            writeLine: () => {},
            writeErrorLine: (message) => {
                errors.push(message);
            },
            setExitCode: (code) => {
                exitCodes.push(code);
            },
            forwardProcessSignal: (signal) => {
                reRaisedSignals.push(signal);
            }
        }
    });

    assert.equal(invocations[1]?.file, process.execPath);
    assert.deepEqual(errors, ["[dev] Failed to launch console: spawn next ENOENT"]);
    assert.deepEqual(exitCodes, [7, 1]);

    await launchDevelopmentConsole({
        consolePort: 3456,
        overrides: {
            repoRoot: "/mock/repo",
            startCommand: makeStartCommand({
                status: null,
                failure: "signal",
                error: new Error("command was terminated by signal SIGTERM"),
                signal: "SIGTERM",
                stdout: "",
                stderr: ""
            }),
            writeLine: () => {},
            writeErrorLine: (message) => {
                errors.push(message);
            },
            setExitCode: (code) => {
                exitCodes.push(code);
            },
            forwardProcessSignal: (signal) => {
                reRaisedSignals.push(signal);
            }
        }
    });

    assert.deepEqual(reRaisedSignals, ["SIGTERM"]);
    assert.deepEqual(exitCodes, [7, 1]);
});

test("launchDevelopmentConsole forwards parent signals while running and detaches handlers on exit", async () => {
    const killedWith: NodeJS.Signals[] = [];
    const exitCodes: number[] = [];
    const baselineSigint = process.listenerCount("SIGINT");
    const baselineSigterm = process.listenerCount("SIGTERM");
    const deferred = Promise.withResolvers<CommandOutcome>();

    const child: RunningCommand = {
        kill: (signal) => {
            killedWith.push(signal);
            return true;
        },
        wait: () => deferred.promise
    };

    const running = launchDevelopmentConsole({
        consolePort: 3300,
        overrides: {
            repoRoot: "/mock/repo",
            startCommand: () => child,
            writeLine: () => {},
            writeErrorLine: () => {},
            setExitCode: (code) => {
                exitCodes.push(code);
            },
            forwardProcessSignal: () => {}
        }
    });

    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);
    assert.equal(process.listenerCount("SIGTERM"), baselineSigterm + 1);

    process.emit("SIGINT", "SIGINT");
    process.emit("SIGTERM", "SIGTERM");
    assert.deepEqual(killedWith, ["SIGINT", "SIGTERM"]);

    deferred.resolve({ status: 130, stdout: "", stderr: "" });
    await running;

    assert.equal(process.listenerCount("SIGINT"), baselineSigint);
    assert.equal(process.listenerCount("SIGTERM"), baselineSigterm);
    assert.deepEqual(exitCodes, [130]);
});
