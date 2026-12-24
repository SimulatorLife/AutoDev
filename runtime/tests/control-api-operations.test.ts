import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    CONTROL_API_AGENT_DETAIL_OPERATION_NAME,
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_SCHEMA_ID,
    CONTROL_API_HOOKS_APPLIED_OPERATION_NAME,
    CONTROL_API_HOOKS_OPERATION_NAME,
    CONTROL_API_MCP_APPLIED_OPERATION_NAME,
    CONTROL_API_MCP_RUNTIME_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PERMISSIONS_OPERATION_NAME,
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_ROUTING_OPERATION_NAME,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    controlApiAgentEnablementPatchResponseSchema
} from "@simulatorlife/autodev-core";
import { EvaluationSourceUnavailableError } from "@simulatorlife/autodev-data";
import { Cli, Openapi, z } from "incur";

import { agentEnablementView } from "../src/control-api/agents-catalog.ts";
import { readControlApiModelCatalog } from "../src/control-api/model-catalog.ts";
import { resetOperationHistoryForTests } from "../src/control-api/operation-audit.ts";
import { type AutoDevelopmentOperationAudit, didHandleAutoDevelopmentOperationsRequest } from "../src/control-api/operations.ts";
import { readControlApiProviderCatalogSnapshot } from "../src/control-api/provider-catalog.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { readControlApiRoutingView } from "../src/control-api/routing-view.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import {
    AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA,
    type AutoDevelopmentOperationPolicyMetadata,
    registerAutoDevelopmentOperationPolicy
} from "../src/operations/policy-metadata.ts";
import { type RouterPersistence, setDefaultPersistenceManager } from "../src/router/persistence/index.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";
import { localIpcEndpoint } from "./support/ipc-endpoint.ts";
import { createScriptedAcpManager } from "./support/xacpx-ipc.ts";

const SERVICE_TOKEN = "s".repeat(64);
const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const EVALUATIONS_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`;
const AGENT_ENABLEMENT_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME}`;
const PERMISSIONS_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PERMISSIONS_OPERATION_NAME}`;
const ROUTING_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_ROUTING_OPERATION_NAME}`;
const MCP_APPLIED_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_MCP_APPLIED_OPERATION_NAME}`;
const MCP_RUNTIME_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_MCP_RUNTIME_OPERATION_NAME}`;
const HOOKS_APPLIED_OPERATION_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_HOOKS_APPLIED_OPERATION_NAME}`;
const operationsCli = createAutoDevelopmentCli({ environment: process.env });
const OBSERVED_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+Z|Z)$/u;
const readOnlyPostOptions = registerAutoDevelopmentOperationPolicy(z.object({ beforeSessionId: z.string() }).strict(), { readOnly: true });
const readOnlyPostCli = Cli.create("operations").command("compare-session-investigations", {
    options: readOnlyPostOptions,
    mcp: { annotations: { readOnlyHint: false } },
    run: ({ options }) => options
});

function canonicalOperationPolicies(): Map<string, AutoDevelopmentOperationPolicyMetadata> {
    type IncurCommandEntry = Record<string, unknown>;
    const policies = new Map<string, AutoDevelopmentOperationPolicyMetadata>();
    const commands = Cli.toCommands.get(operationsCli);
    if (!commands) return policies;

    const addPolicy = (namePath: string[], entry: IncurCommandEntry): void => {
        const schema = entry.options;
        if (!schema || typeof schema !== "object") return;
        const metadata = AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.get(schema as z.ZodType);
        if (metadata) policies.set(namePath.join("_"), metadata);
    };

    const visit = (entries: ReadonlyMap<string, unknown>, prefix: string[] = []): void => {
        for (const [name, value] of entries) {
            if (!value || typeof value !== "object") continue;
            const entry = value as IncurCommandEntry;
            if ("_alias" in entry || "_fetch" in entry) continue;
            const namePath = [...prefix, name];
            if (entry._group === true) {
                if (entry.root && typeof entry.root === "object") addPolicy(namePath, entry.root as IncurCommandEntry);
                if (entry.commands instanceof Map) visit(entry.commands as ReadonlyMap<string, unknown>, namePath);
            } else {
                addPolicy(namePath, entry);
            }
        }
    };

    visit(commands);
    return policies;
}

function canonicalOperationHttpLocation(operationName: string): { readonly method: string; readonly path: string } {
    const paths = Openapi.fromCli(operationsCli).paths ?? {};
    for (const [routePath, pathItem] of Object.entries(paths)) {
        if (typeof pathItem !== "object" || pathItem === null || routePath.split("/").filter(Boolean).join("_") !== operationName) continue;
        const method = (["get", "post", "put", "patch", "delete"] as const).find((candidate) => Object.hasOwn(pathItem, candidate));
        if (method) return { method: method.toUpperCase(), path: routePath };
    }
    throw new Error(`Operation ${operationName} has no generated HTTP route.`);
}

async function withControlApiConfig<T>(run: () => Promise<T>): Promise<T> {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_VIEWERS = "viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "operator";
    try {
        return await run();
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previousViewers;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }
}

test("the Control API requires its bearer credential before admitting the Incur operations surface", async () => {
    const request = makeRequest("GET", CONTROL_API_OPERATIONS_PATH + "/openapi.json");
    Object.assign(request.headers, {
        authorization: "Bearer invalid",
        "x-autodev-actor": "viewer"
    });
    const response = responseRecorder();

    await withControlApiConfig(() => didHandleControlApiRequest(request, response, CONTROL_API_OPERATIONS_PATH + "/openapi.json"));

    assert.equal(response.statusCode, 401);
});

test("viewers receive the generated OpenAPI document but cannot mutate through the Control API", async () => {
    await withControlApiConfig(async () => {
        const specificationRequest = makeRequest("GET", CONTROL_API_OPERATIONS_PATH + "/openapi.json");
        Object.assign(specificationRequest.headers, {
            authorization: "Bearer " + SERVICE_TOKEN,
            "x-autodev-actor": "viewer"
        });
        const specificationResponse = responseRecorder();
        await didHandleControlApiRequest(specificationRequest, specificationResponse, CONTROL_API_OPERATIONS_PATH + "/openapi.json");
        assert.equal(specificationResponse.statusCode, 200);
        assert.equal(typeof responseBody(specificationResponse)?.openapi, "string");

        const mutationRoute = CONTROL_API_OPERATIONS_PATH + "/update-provider-routing";
        const mutationRequest = makeRequest("PATCH", mutationRoute, { provider: "codex", enabled: false });
        Object.assign(mutationRequest.headers, {
            authorization: "Bearer " + SERVICE_TOKEN,
            "x-autodev-actor": "viewer"
        });
        const mutationResponse = responseRecorder();
        await didHandleControlApiRequest(mutationRequest, mutationResponse, mutationRoute);
        assert.equal(mutationResponse.statusCode, 403);
    });
});

test("the Control API forwards an authenticated read through Incur and preserves query parameters", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/list-recent-sessions";
    const incoming = makeRequest("GET", route + "?limit=3");
    Object.assign(incoming.headers, {
        authorization: "Bearer private-service-token",
        "x-autodev-actor": "viewer",
        "x-autodev-playtest-session": "caller-controlled-session"
    });
    let received: Request | undefined;
    const audit: AutoDevelopmentOperationAudit[] = [];

    const response = responseRecorder();
    const handled = await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: operationsCli,
            fetch: async (request) => {
                received = request;
                return Response.json({ ok: true, data: { limit: 3 } });
            },
            audit: (record) => {
                audit.push(record);
            }
        }
    );

    assert.equal(handled, true);
    assert.equal(received?.method, "GET");
    assert.equal(received?.url, "http://127.0.0.1/list-recent-sessions?limit=3");
    assert.equal(received?.headers.get("authorization"), null, "Control API credentials stay at the gateway");
    assert.equal(received?.headers.get("x-autodev-actor"), null);
    assert.equal(received?.headers.get("x-autodev-playtest-session"), null);
    assert.equal(response.statusCode, 200);
    assert.equal((responseBody(response)?.data as { limit: number }).limit, 3);
    assert.deepEqual(audit, [], "read operations do not create mutation audit records");
});

test("Incur HTTP operations preserve repeated query values for array options", async () => {
    const listValuesOptions = z.object({ value: z.array(z.string()).min(1) }).strict();
    const operation = Cli.create("operations").command("list-values", {
        description: "List values selected by repeated query parameters.",
        options: listValuesOptions,
        output: z.array(z.string()),
        mcp: { annotations: { readOnlyHint: true } },
        run: ({ options }) => options.value
    });
    const route = `${CONTROL_API_OPERATIONS_PATH}/list-values`;
    const incoming = makeRequest("GET", `${route}?value=first&value=second`);
    const response = responseRecorder();

    const handled = await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        { cli: operation, fetch: (request) => operation.fetch(request) }
    );

    assert.equal(handled, true);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(responseBody(response)?.data, ["first", "second"]);
});

test("viewers can read router status through the canonical Incur operation", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/get-router-status";
    const incoming = makeRequest("GET", route);
    const response = responseRecorder();
    const audit: AutoDevelopmentOperationAudit[] = [];
    let forwarded: Request | undefined;

    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: operationsCli,
            fetch: async (request) => {
                forwarded = request;
                return Response.json({ ok: true, data: { router: "test" } });
            },
            audit: (record) => {
                audit.push(record);
            }
        }
    );

    assert.equal(forwarded?.method, "GET");
    assert.equal(response.statusCode, 200);
    assert.deepEqual(audit, [], "read-only router status does not create a mutation audit record");
});

test("evaluations return the same canonical data through CLI, MCP, and the authenticated HTTP gateway", async () => {
    const evaluation = {
        id: "evaluation-parity-1",
        agentRole: "orchestrator",
        promptName: "parity",
        model: "gpt-5.6-terra",
        metrics: [{ name: "quality", value: 0.95, pass: true }],
        passed: true,
        timestamp: "2026-11-01T00:00:00.000Z"
    };
    const page = { results: [evaluation], total: 2 };
    const evaluationRepository = { listEvaluations: async () => page };
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "evaluations-parity"
    };
    const cli = createAutoDevelopmentCli({ environment, evaluationRepository });
    const expected = {
        schema: CONTROL_API_EVALUATIONS_SCHEMA_ID,
        source: "openlit_evaluation",
        readOnly: true,
        totalEvaluations: 2,
        truncated: true,
        evaluations: [evaluation]
    };

    const operationResponse = await cli.fetch(new Request(`http://autodev.test/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`));
    assert.equal(operationResponse.status, 200);
    const operationResult = (await operationResponse.json()) as { readonly data: unknown };
    assert.deepEqual(operationResult.data, expected);

    const cliChunks: string[] = [];
    let cliExitCode = 0;
    await cli.serve([CONTROL_API_EVALUATIONS_OPERATION_NAME, "--json"], {
        exit: (code) => {
            cliExitCode = code;
        },
        stdout: (chunk) => {
            cliChunks.push(chunk);
        }
    });
    assert.equal(cliExitCode, 0);
    const cliEnvelope = JSON.parse(cliChunks.join("")) as { readonly ok?: boolean; readonly data?: unknown };
    assert.deepEqual(cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope, expected);

    const mcpResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: CONTROL_API_EVALUATIONS_OPERATION_NAME, arguments: {} }
            })
        })
    );
    assert.equal(mcpResponse.status, 200);
    const mcpResult = (await mcpResponse.json()) as {
        readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
    };
    const textContent = mcpResult.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(textContent);
    assert.deepEqual(JSON.parse(textContent), expected);

    const incoming = makeRequest("GET", EVALUATIONS_OPERATION_PATH);
    Object.assign(incoming.headers, {
        authorization: "Bearer " + SERVICE_TOKEN,
        "x-autodev-actor": "viewer"
    });
    const gatewayResponse = responseRecorder();
    await withControlApiConfig(() =>
        didHandleControlApiRequest(incoming, gatewayResponse, EVALUATIONS_OPERATION_PATH, {
            repositoryRoot: REPOSITORY_ROOT,
            evaluationRepository
        })
    );
    assert.equal(gatewayResponse.statusCode, 200);
    assert.deepEqual(responseBody(gatewayResponse)?.data, expected);
});

test("prompt and skill reads return the same canonical data through CLI, MCP, and the HTTP operation gateway", async () => {
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "prompt-skill-read-parity"
    };
    const cli = createAutoDevelopmentCli({ environment });
    const normalizeObservationTimes = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(normalizeObservationTimes);
        if (typeof value !== "object" || value === null) return value;
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([key, nested]) => [
                key,
                key === "lastApplyAt" || key === "lastObservationAt"
                    ? nested === null
                        ? null
                        : "<observation-time>"
                    : normalizeObservationTimes(nested)
            ])
        );
    };
    const optionsByOperation: Array<{
        readonly name: string;
        readonly options: Readonly<Record<string, string | number>>;
    }> = [
        { name: CONTROL_API_PROMPTS_OPERATION_NAME, options: {} },
        { name: CONTROL_API_PROMPT_DETAIL_OPERATION_NAME, options: { name: "dry" } },
        { name: CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME, options: { name: "dry", offset: 0 } },
        { name: CONTROL_API_SKILLS_OPERATION_NAME, options: {} },
        { name: CONTROL_API_SKILL_CONTENT_OPERATION_NAME, options: { name: "lsp-mcp-server" } }
    ];

    const runCli = async (name: string, options: Readonly<Record<string, string | number>>): Promise<unknown> => {
        const chunks: string[] = [];
        let exitCode = 0;
        const arguments_ = [name];
        for (const [key, value] of Object.entries(options)) {
            const flag = key.replaceAll(/[A-Z]/gu, (character) => "-" + character.toLowerCase());
            arguments_.push("--" + flag, String(value));
        }
        arguments_.push("--json");
        await cli.serve(arguments_, {
            exit: (code) => {
                exitCode = code;
            },
            stdout: (chunk) => {
                chunks.push(chunk);
            }
        });
        assert.equal(exitCode, 0, chunks.join(""));
        const envelope = JSON.parse(chunks.join("")) as { readonly ok?: boolean; readonly data?: unknown };
        return envelope.ok === true ? envelope.data : envelope;
    };
    const runMcp = async (name: string, options: Readonly<Record<string, string | number>>): Promise<unknown> => {
        const response = await cli.fetch(
            new Request("http://autodev.test/mcp", {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name, arguments: options }
                })
            })
        );
        assert.equal(response.status, 200);
        const envelope = (await response.json()) as {
            readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
        };
        const content = envelope.result?.content?.find((entry) => entry.type === "text")?.text;
        assert.ok(content, name + " should return JSON text through MCP");
        return JSON.parse(content);
    };
    const runGateway = async (name: string, options: Readonly<Record<string, string | number>>): Promise<unknown> => {
        const route = `${CONTROL_API_OPERATIONS_PATH}/${name}`;
        const query = new URLSearchParams(Object.entries(options).map(([key, value]) => [key, String(value)]));
        const requestPath = query.size > 0 ? route + "?" + query.toString() : route;
        const incoming = makeRequest("GET", requestPath);
        Object.assign(incoming.headers, {
            authorization: "Bearer " + SERVICE_TOKEN,
            "x-autodev-actor": "viewer"
        });
        const response = responseRecorder();
        await didHandleAutoDevelopmentOperationsRequest(
            incoming,
            response,
            route,
            { actor: "viewer", role: "viewer" },
            { cli, fetch: (request) => cli.fetch(request) }
        );
        assert.equal(response.statusCode, 200, response.body);
        return responseBody(response)?.data;
    };

    const history = (await runCli(CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME, { name: "dry", offset: 0 })) as {
        readonly versions?: readonly { readonly versionHash?: string }[];
    };
    const versionHash = history.versions?.[0]?.versionHash;
    assert.ok(versionHash, "the checked-in dry command has committed history to read");

    optionsByOperation.push({
        name: CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
        options: { name: "dry", versionHash }
    });

    for (const { name, options } of optionsByOperation) {
        const cliData = await runCli(name, options);
        const mcpData = await runMcp(name, options);
        const gatewayData = await runGateway(name, options);
        assert.deepEqual(normalizeObservationTimes(mcpData), normalizeObservationTimes(cliData), name + " CLI/MCP parity");
        assert.deepEqual(normalizeObservationTimes(gatewayData), normalizeObservationTimes(cliData), name + " CLI/HTTP parity");
    }
});

test("canonical read operations match across CLI, MCP, and the authenticated gateway", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-control-read-"));
    const temporaryDirectory = createShortTemporaryDirectory("routing-parity-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = localIpcEndpoint(temporaryDirectory, "routing.sock");
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        manager: createScriptedAcpManager(async () => "unused"),
        readRoutingView: () => readControlApiRoutingView(Date.now())
    });
    try {
        await withControlApiConfig(async () => {
            const environment: NodeJS.ProcessEnv = {
                ...process.env,
                CODEX_HOME: codexHome,
                XACPX_ORCHESTRATION_SOCKET: socketPath,
                AUTODEV_AGENT_ROLE: "orchestrator",
                AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
                AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
                AUTODEV_XACPX_COORDINATOR_SESSION: "permissions-routing-parity"
            };
            const cli = createAutoDevelopmentCli({ environment });

            const runCli = async (operation: string, arguments_: readonly string[]): Promise<unknown> => {
                const chunks: string[] = [];
                let exitCode = 0;
                await cli.serve([operation, ...arguments_, "--json"], {
                    exit: (code) => {
                        exitCode = code;
                    },
                    stdout: (chunk) => {
                        chunks.push(chunk);
                    }
                });
                assert.equal(exitCode, 0, chunks.join(""));
                const envelope = JSON.parse(chunks.join("")) as { readonly ok?: boolean; readonly data?: unknown };
                return envelope.ok === true ? envelope.data : envelope;
            };

            const runMcp = async (operation: string, arguments_: Readonly<Record<string, unknown>>): Promise<unknown> => {
                const response = await cli.fetch(
                    new Request("http://autodev.test/mcp", {
                        method: "POST",
                        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                        body: JSON.stringify({
                            jsonrpc: "2.0",
                            id: 1,
                            method: "tools/call",
                            params: { name: operation, arguments: arguments_ }
                        })
                    })
                );
                assert.equal(response.status, 200);
                const envelope = (await response.json()) as {
                    readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
                };
                const content = envelope.result?.content?.find((entry) => entry.type === "text")?.text;
                assert.ok(content, operation + " should return JSON text through MCP");
                return JSON.parse(content);
            };

            const cases: {
                readonly operation: string;
                readonly route: string;
                readonly cliArgs: readonly string[];
                readonly mcpArgs: Readonly<Record<string, unknown>>;
                readonly query?: string;
            }[] = [
                {
                    operation: CONTROL_API_PERMISSIONS_OPERATION_NAME,
                    route: PERMISSIONS_OPERATION_PATH,
                    cliArgs: [],
                    mcpArgs: {}
                },
                {
                    operation: CONTROL_API_ROUTING_OPERATION_NAME,
                    route: ROUTING_OPERATION_PATH,
                    cliArgs: [],
                    mcpArgs: {}
                },
                {
                    operation: CONTROL_API_MCP_APPLIED_OPERATION_NAME,
                    route: MCP_APPLIED_OPERATION_PATH,
                    cliArgs: [],
                    mcpArgs: {}
                },
                {
                    operation: CONTROL_API_MCP_RUNTIME_OPERATION_NAME,
                    route: MCP_RUNTIME_OPERATION_PATH,
                    cliArgs: [],
                    mcpArgs: {}
                },
                {
                    operation: CONTROL_API_HOOKS_OPERATION_NAME,
                    route: CONTROL_API_OPERATIONS_PATH + "/" + CONTROL_API_HOOKS_OPERATION_NAME,
                    cliArgs: [],
                    mcpArgs: {}
                },
                {
                    operation: CONTROL_API_HOOKS_APPLIED_OPERATION_NAME,
                    route: HOOKS_APPLIED_OPERATION_PATH,
                    cliArgs: [],
                    mcpArgs: {}
                },
                {
                    operation: CONTROL_API_AGENT_DETAIL_OPERATION_NAME,
                    route: CONTROL_API_OPERATIONS_PATH + "/" + CONTROL_API_AGENT_DETAIL_OPERATION_NAME,
                    cliArgs: ["--role", "orchestrator"],
                    mcpArgs: { role: "orchestrator" },
                    query: "role=orchestrator"
                }
            ];

            const normalizeObservedTimestamps = (value: unknown): unknown => {
                if (Array.isArray(value)) return value.map(normalizeObservedTimestamps);
                if (typeof value === "string" && OBSERVED_TIMESTAMP.test(value)) {
                    return "<observed-time>";
                }
                if (typeof value === "object" && value !== null) {
                    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeObservedTimestamps(item)]));
                }
                return value;
            };

            for (const operationCase of cases) {
                const expected = await runCli(operationCase.operation, operationCase.cliArgs);
                assert.deepEqual(
                    normalizeObservedTimestamps(await runMcp(operationCase.operation, operationCase.mcpArgs)),
                    normalizeObservedTimestamps(expected),
                    operationCase.operation + " MCP result matches CLI"
                );

                const incoming = makeRequest("GET", operationCase.route + (operationCase.query ? "?" + operationCase.query : ""));
                Object.assign(incoming.headers, {
                    authorization: "Bearer " + SERVICE_TOKEN,
                    "x-autodev-actor": "viewer"
                });
                const response = responseRecorder();
                await didHandleControlApiRequest(incoming, response, operationCase.route, {
                    repositoryRoot: REPOSITORY_ROOT,
                    codexHome
                });
                assert.equal(response.statusCode, 200, response.body);
                assert.deepEqual(
                    normalizeObservedTimestamps(responseBody(response)?.data),
                    normalizeObservedTimestamps(expected),
                    operationCase.operation + " authenticated HTTP result matches CLI"
                );
            }
        });
    } finally {
        await orchestration.close();
        rmSync(temporaryDirectory, { recursive: true, force: true });
        rmSync(codexHome, { recursive: true, force: true });
    }
});

test("agent enablement returns the same canonical mutation through CLI, MCP, and the authenticated HTTP gateway", async () => {
    const previousPolicyState = ROUTING_POLICY.runtimeState();
    const previousPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    const role = "worker";

    try {
        const initial = agentEnablementView(role);
        assert.equal(initial.kind, "observed", "the fixture exposes a routable worker Agent");
        if (initial.kind !== "observed") return;
        const requestBody = {
            role,
            enabled: !initial.enabled,
            expectedRevision: initial.revision
        };
        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "agent-enablement-parity"
        };
        const operatorCli = createAutoDevelopmentCli({ environment, operatorActor: "operator" });
        const runAtBaseline = async <T>(run: () => Promise<T>): Promise<T> => {
            ROUTING_POLICY.restoreRuntimeState(previousPolicyState);
            resetOperationHistoryForTests();
            return run();
        };

        const cliData = await runAtBaseline(async () => {
            const chunks: string[] = [];
            let exitCode = 0;
            await operatorCli.serve(
                [
                    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
                    "--role",
                    role,
                    "--enabled",
                    String(requestBody.enabled),
                    "--expected-revision",
                    requestBody.expectedRevision,
                    "--json"
                ],
                {
                    exit: (code) => {
                        exitCode = code;
                    },
                    stdout: (chunk) => {
                        chunks.push(chunk);
                    }
                }
            );
            assert.equal(exitCode, 0, chunks.join(""));
            const result = JSON.parse(chunks.join("")) as { readonly ok?: boolean; readonly data?: unknown };
            return controlApiAgentEnablementPatchResponseSchema.parse(result.ok === true ? result.data : result);
        });

        const mcpData = await runAtBaseline(async () => {
            const response = await operatorCli.fetch(
                new Request("http://autodev.test/mcp", {
                    method: "POST",
                    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        method: "tools/call",
                        params: { name: CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME, arguments: requestBody }
                    })
                })
            );
            assert.equal(response.status, 200);
            const envelope = (await response.json()) as {
                readonly result?: { readonly isError?: boolean; readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
            };
            assert.notEqual(envelope.result?.isError, true);
            const textContent = envelope.result?.content?.find((content) => content.type === "text")?.text;
            assert.ok(textContent);
            return controlApiAgentEnablementPatchResponseSchema.parse(JSON.parse(textContent));
        });

        const gatewayData = await runAtBaseline(async () => {
            const incoming = makeRequest("PATCH", AGENT_ENABLEMENT_OPERATION_PATH, requestBody);
            Object.assign(incoming.headers, {
                authorization: "Bearer " + SERVICE_TOKEN,
                "x-autodev-actor": "operator"
            });
            const response = responseRecorder();
            await withControlApiConfig(() =>
                didHandleControlApiRequest(incoming, response, AGENT_ENABLEMENT_OPERATION_PATH, { repositoryRoot: REPOSITORY_ROOT })
            );
            assert.equal(response.statusCode, 200);
            return controlApiAgentEnablementPatchResponseSchema.parse(responseBody(response)?.data);
        });

        const canonical = (value: typeof cliData) => ({
            ...value,
            reconciliation: {
                ...value.reconciliation,
                status: {
                    ...value.reconciliation.status,
                    lastApplyAt: "<applied>",
                    lastObservationAt: "<applied>"
                }
            }
        });
        assert.equal(cliData.role, role);
        assert.equal(cliData.enabled, requestBody.enabled);
        assert.equal(cliData.previous, initial.enabled);
        assert.equal(cliData.actor, "operator");
        assert.notEqual(cliData.revision, initial.revision);
        assert.deepEqual(canonical(mcpData), canonical(cliData));
        assert.deepEqual(canonical(gatewayData), canonical(cliData));
    } finally {
        ROUTING_POLICY.restoreRuntimeState(previousPolicyState);
        resetOperationHistoryForTests();
        setDefaultPersistenceManager(previousPersistence);
    }
});

test("an unavailable evaluation source keeps its sanitized 503 through the Incur gateway", async () => {
    const incoming = makeRequest("GET", EVALUATIONS_OPERATION_PATH);
    Object.assign(incoming.headers, {
        authorization: "Bearer " + SERVICE_TOKEN,
        "x-autodev-actor": "viewer"
    });
    const response = responseRecorder();
    const evaluationRepository = {
        listEvaluations: async () => {
            throw new EvaluationSourceUnavailableError();
        }
    };

    await withControlApiConfig(() =>
        didHandleControlApiRequest(incoming, response, EVALUATIONS_OPERATION_PATH, {
            repositoryRoot: REPOSITORY_ROOT,
            evaluationRepository
        })
    );

    assert.equal(response.statusCode, 503);
    const error = responseBody(response)?.error as { readonly code?: string; readonly message?: string };
    assert.equal(error.code, "autodev_control_evaluations_unavailable");
    assert.equal(error.message, "Evaluation history is unavailable from the telemetry store.");
});

test("viewers can POST a schema-marked read-only operation even when its MCP hint says writable", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/compare-session-investigations";
    const incoming = makeRequest("POST", route, { beforeSessionId: "before" });
    const response = responseRecorder();
    const audit: AutoDevelopmentOperationAudit[] = [];
    let received: Request | undefined;

    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: readOnlyPostCli,
            fetch: async (request) => {
                received = request;
                return Response.json({ ok: true });
            },
            audit: (record) => {
                audit.push(record);
            }
        }
    );

    assert.equal(received?.method, "POST");
    assert.deepEqual(await received?.json(), { beforeSessionId: "before" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(audit, [], "canonical input-schema metadata defines access; MCP annotations remain client hints");

    const mcpRoute = CONTROL_API_OPERATIONS_PATH + "/mcp";
    const mcpIncoming = makeRequest("POST", mcpRoute, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "compare-session-investigations", arguments: { beforeSessionId: "before" } }
    });
    const mcpResponse = responseRecorder();
    let isMcpWasFetched = false;
    await didHandleAutoDevelopmentOperationsRequest(
        mcpIncoming,
        mcpResponse,
        mcpRoute,
        { actor: "viewer", role: "viewer" },
        {
            cli: readOnlyPostCli,
            fetch: async () => {
                isMcpWasFetched = true;
                return Response.json({ ok: true });
            }
        }
    );
    assert.equal(mcpResponse.statusCode, 200, mcpResponse.body);
    assert.equal(isMcpWasFetched, true);
});

test("viewer MCP tool calls use canonical methods and operator metadata", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/mcp";
    const readIncoming = makeRequest("POST", route, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
            name: "get-session-investigation-comparison",
            arguments: { beforeSessionId: "before", afterSessionId: "after" }
        }
    });
    const readResponse = responseRecorder();
    const readAudit: AutoDevelopmentOperationAudit[] = [];
    let readCall: Request | undefined;

    await didHandleAutoDevelopmentOperationsRequest(
        readIncoming,
        readResponse,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: operationsCli,
            fetch: async (request) => {
                readCall = request;
                return Response.json({ ok: true });
            },
            audit: (record) => {
                readAudit.push(record);
            }
        }
    );

    assert.equal(readResponse.statusCode, 200);
    assert.equal(readCall?.method, "POST");
    assert.equal(((await readCall?.json()) as { method: string }).method, "tools/call");
    assert.deepEqual(readAudit, []);

    const writeIncoming = makeRequest("POST", route, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "update-provider-routing", arguments: { provider: "codex" } }
    });
    const writeResponse = responseRecorder();
    const writeAudit: AutoDevelopmentOperationAudit[] = [];
    let wasWriteCalled = false;

    await didHandleAutoDevelopmentOperationsRequest(
        writeIncoming,
        writeResponse,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: operationsCli,
            fetch: async () => {
                wasWriteCalled = true;
                return Response.json({ ok: true });
            },
            audit: (record) => {
                writeAudit.push(record);
            }
        }
    );

    assert.equal(writeResponse.statusCode, 403);
    assert.equal(wasWriteCalled, false);
    assert.deepEqual(writeAudit, [
        {
            actor: { actor: "viewer", role: "viewer" },
            operation: "update-provider-routing",
            outcome: "denied",
            action: "update_provider_routing",
            resource: "/control/operations/update-provider-routing",
            changes: null,
            reason: "operator_required"
        }
    ]);
});

test("viewer MCP access does not trust a readOnlyHint on a writable Incur operation", async () => {
    const cli = Cli.create("operations").command("create-report", {
        options: z.object({}).strict(),
        mcp: { annotations: { readOnlyHint: true } },
        run: () => ({ created: true })
    });
    const route = CONTROL_API_OPERATIONS_PATH + "/mcp";
    const incoming = makeRequest("POST", route, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create-report", arguments: {} }
    });
    const response = responseRecorder();
    let wasCalled = false;

    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli,
            fetch: async () => {
                wasCalled = true;
                return Response.json({ ok: true });
            }
        }
    );

    assert.equal(response.statusCode, 403);
    assert.equal(wasCalled, false);
});

test("unsupported HTTP methods on generated routes return their Incur-derived Allow method", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/list-recent-sessions";
    const incoming = makeRequest("PATCH", route);
    const response = responseRecorder();
    const audit: AutoDevelopmentOperationAudit[] = [];
    let wasFetched = false;

    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: operationsCli,
            fetch: async () => {
                wasFetched = true;
                return new Response(null, { status: 404 });
            },
            audit: (record) => {
                audit.push(record);
            }
        }
    );

    assert.equal(wasFetched, false, "unsupported methods are rejected at the gateway before an operation runs");
    assert.equal(response.statusCode, 405);
    assert.equal(response.headers.allow, "GET");
    assert.deepEqual(audit, []);
});

test("Incur OpenAPI and HTTP handling use Zod input defaults and repeated query values", async () => {
    const queryOptions = z
        .object({
            id: z.string(),
            includeEfficiency: z.boolean().default(true),
            tags: z.array(z.string()).optional()
        })
        .strict();
    const cli = Cli.create("query-contract").command("get-query", {
        options: queryOptions,
        run: ({ options }) => options
    });
    const operation = (
        Openapi.fromCli(cli).paths?.["/get-query"] as unknown as {
            readonly get: {
                readonly parameters: Array<{
                    readonly name: string;
                    readonly required?: boolean;
                    readonly schema?: { readonly type?: string; readonly default?: unknown };
                }>;
            };
        }
    ).get;
    const parameters = new Map(operation.parameters.map((parameter) => [parameter.name, parameter]));

    assert.equal(parameters.get("id")?.required, true);
    assert.equal(parameters.get("includeEfficiency")?.required, undefined);
    assert.equal(parameters.get("includeEfficiency")?.schema?.default, true);
    assert.equal(parameters.get("tags")?.schema?.type, "array");

    const singleArrayResponse = await cli.fetch(new Request("http://127.0.0.1/get-query?id=session&tags=only"));
    assert.equal(singleArrayResponse.status, 200);
    const singleArrayData = (await singleArrayResponse.json()) as { data: unknown };
    assert.deepEqual(singleArrayData.data, { id: "session", includeEfficiency: true, tags: ["only"] });

    const response = await cli.fetch(new Request("http://127.0.0.1/get-query?id=session&tags=first&tags=second"));
    assert.equal(response.status, 200);
    const queryResponse = (await response.json()) as { data: unknown };
    assert.deepEqual(queryResponse.data, {
        id: "session",
        includeEfficiency: true,
        tags: ["first", "second"]
    });

    const duplicateScalar = await cli.fetch(new Request("http://127.0.0.1/get-query?id=first&id=second"));
    assert.equal(duplicateScalar.status, 400);

    const globalOptions = z.object({ tags: z.array(z.string()).optional() });
    const globalCommandOptions = z.object({ id: z.string() }).strict();
    const globalCli = Cli.create("global-query-contract", { globals: globalOptions });
    const globalArrayCli = globalCli.command("get-query", {
        options: globalCommandOptions,
        run: ({ options, globals }) => ({ id: options.id, tags: globals.tags })
    });
    const globalArrayRequest = new Request("http://127.0.0.1/get-query?id=session&tags=only");
    const globalArrayResponse = await globalArrayCli.fetch(globalArrayRequest);
    assert.equal(globalArrayResponse.status, 200);
    const globalArrayData = (await globalArrayResponse.json()) as { data: unknown };
    assert.deepEqual(globalArrayData.data, { id: "session", tags: ["only"] });
});
test("the Control API preserves temporary-unavailability HTTP statuses from canonical Incur errors", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/list-recent-sessions";
    for (const code of ["autodev_task_lookup_unavailable", "autodev_chatgpt_lookup_store_unavailable", "autodev_control_qualification_unavailable"]) {
        const incoming = makeRequest("GET", route);
        const response = responseRecorder();
        const payload = { ok: false, error: { code, message: "The lookup store is unavailable." } };

        await didHandleAutoDevelopmentOperationsRequest(
            incoming,
            response,
            route,
            { actor: "viewer", role: "viewer" },
            { cli: operationsCli, fetch: async () => Response.json(payload, { status: 500 }) }
        );

        assert.equal(response.statusCode, 503);
        assert.deepEqual(responseBody(response), payload, "the HTTP adapter changes status while preserving the Incur error body");
    }
});

test("agent detail HTTP statuses come from its canonical operation metadata", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/" + CONTROL_API_AGENT_DETAIL_OPERATION_NAME;
    const cases = [
        ["autodev_control_api_unknown_agent", 404],
        ["autodev_control_api_execution_contract_not_observed", 503]
    ] as const;

    for (const [code, status] of cases) {
        const incoming = makeRequest("GET", route + "?role=unknown-role");
        const response = responseRecorder();
        const payload = { ok: false, error: { code, message: "The agent detail could not be read." } };

        await didHandleAutoDevelopmentOperationsRequest(
            incoming,
            response,
            route,
            { actor: "viewer", role: "viewer" },
            { cli: operationsCli, fetch: async () => Response.json(payload, { status: 500 }) }
        );

        assert.equal(response.statusCode, status, code);
        assert.deepEqual(responseBody(response), payload);
    }
});

test("operators reach the canonical Incur mutation handler, which owns provider mutation auditing", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/update-provider-routing";
    const incoming = makeRequest("PATCH", route, {
        provider: "codex",
        scope: "subagent",
        priority: 1
    });
    Object.assign(incoming.headers, {
        authorization: "Bearer private-service-token",
        "x-autodev-actor": "operator"
    });
    let received: Request | undefined;
    const audit: AutoDevelopmentOperationAudit[] = [];

    const response = responseRecorder();
    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "operator", role: "operator" },
        {
            cli: operationsCli,
            fetch: async (request) => {
                received = request;
                return Response.json({ ok: true });
            },
            audit: (record) => {
                audit.push(record);
            }
        }
    );

    assert.equal(received?.method, "PATCH");
    assert.equal(received?.url, "http://127.0.0.1/update-provider-routing");
    assert.deepEqual(await received?.json(), { provider: "codex", scope: "subagent", priority: 1 });
    assert.equal(received?.headers.get("authorization"), null);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(audit, [], "the provider operation records its domain audit instead of a duplicate gateway record");
});

test("viewers are refused before a mutating Incur operation executes", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/update-provider-routing";
    const incoming = makeRequest("PATCH", route, {
        provider: "codex",
        enabled: false
    });
    const audit: AutoDevelopmentOperationAudit[] = [];
    let wasCalled = false;
    const response = responseRecorder();

    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli: operationsCli,
            fetch: async () => {
                wasCalled = true;
                return Response.json({ ok: true });
            },
            audit: (record) => {
                audit.push(record);
            }
        }
    );

    assert.equal(response.statusCode, 403);
    assert.equal(wasCalled, false);
    assert.equal(audit[0]?.outcome, "denied");
    assert.equal(audit[0]?.reason, "operator_required", "the gateway reads the required role from the canonical input schema");
});

test("gateway audit changes callbacks receive canonical operation output", async () => {
    const input = registerAutoDevelopmentOperationPolicy(z.object({ importedRows: z.number() }).strict(), {
        requiredRole: "operator",
        audit: {
            changes: (_input, output) =>
                typeof output === "object" && output !== null ? { importedRows: (output as { importedRows: number }).importedRows } : null
        }
    });
    const cli = Cli.create("operations").command("import-human-responses", {
        options: input,
        output: z.object({ importedRows: z.number() }).strict(),
        run: () => ({ importedRows: 3 })
    });
    const route = CONTROL_API_OPERATIONS_PATH + "/import-human-responses";
    const deniedAudit: AutoDevelopmentOperationAudit[] = [];
    const deniedResponse = responseRecorder();
    await didHandleAutoDevelopmentOperationsRequest(
        makeRequest("POST", route, { importedRows: 3 }),
        deniedResponse,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli,
            fetch: (request) => cli.fetch(request),
            audit: (record) => {
                deniedAudit.push(record);
            }
        }
    );
    assert.equal(deniedResponse.statusCode, 403);
    assert.equal(deniedAudit[0]?.changes, null);

    const incoming = makeRequest("POST", route, { importedRows: 3 });
    const audit: AutoDevelopmentOperationAudit[] = [];
    const response = responseRecorder();

    await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "operator", role: "operator" },
        {
            cli,
            fetch: (request) => cli.fetch(request),
            audit: (record) => {
                audit.push(record);
            }
        }
    );

    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(audit[0]?.changes, { importedRows: 3 });
});

test("canonical operation input schemas carry gateway role, body-limit, and HTTP status metadata", async () => {
    const policies = canonicalOperationPolicies();
    assert.deepEqual(policies.get(CONTROL_API_AGENT_DETAIL_OPERATION_NAME)?.httpErrorStatuses, {
        autodev_control_api_unknown_agent: 404,
        autodev_control_api_execution_contract_not_observed: 503
    });
    assert.deepEqual(policies.get(CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME)?.httpErrorStatuses, {
        autodev_control_api_unknown_agent: 404,
        autodev_control_api_agent_alias_unavailable: 409,
        autodev_control_api_agent_enablement_conflict: 409,
        autodev_control_api_persistence_failed: 500
    });
    const analystListPolicy = policies.get("playtesting_listAnalystReviewRuns");
    assert.equal(analystListPolicy?.readOnly, true);
    assert.equal(analystListPolicy?.httpErrorStatuses?.playtest_unavailable, 503);
    assert.equal(analystListPolicy?.httpErrorStatuses?.playtest_data_source_unavailable, 503);
    assert.equal(analystListPolicy?.httpErrorStatuses?.autodev_control_playtesting_workspace_not_found, 404);
    const analystDispatchPolicy = policies.get("playtesting_dispatchAnalystReview");
    assert.equal(analystDispatchPolicy?.requiredRole, "operator");
    assert.equal(analystDispatchPolicy?.maxRequestBodyBytes, 65_536);
    assert.equal(analystDispatchPolicy?.httpErrorStatuses?.playtest_unavailable, 503);
    const operatorPolicies = [...policies].filter(([, metadata]) => metadata.requiredRole === "operator");
    assert.ok(operatorPolicies.length > 0);
    for (const [operation] of operatorPolicies) {
        const { method, path: operationPath } = canonicalOperationHttpLocation(operation);
        const route = CONTROL_API_OPERATIONS_PATH + operationPath;
        const incoming = makeRequest(method, route, method === "GET" ? undefined : {});
        const response = responseRecorder();
        let wasCalled = false;

        await didHandleAutoDevelopmentOperationsRequest(
            incoming,
            response,
            route,
            { actor: "viewer", role: "viewer" },
            {
                cli: operationsCli,
                fetch: async () => {
                    wasCalled = true;
                    return Response.json({ ok: true });
                }
            }
        );

        assert.equal(response.statusCode, 403, operation + " requires its canonical operator policy");
        assert.equal(wasCalled, false, operation + " is denied before its handler executes");
    }

    const bodyLimitPolicies = [...policies].filter(([, metadata]) => metadata.maxRequestBodyBytes !== undefined);
    assert.ok(bodyLimitPolicies.length > 0);
    assert.ok(
        bodyLimitPolicies.every(([, metadata]) => Number.isSafeInteger(metadata.maxRequestBodyBytes) && metadata.maxRequestBodyBytes! > 0),
        "canonical body limits are positive byte counts"
    );
});

test("canonical input-schema body limits are enforced by the HTTP gateway", async () => {
    const policies = canonicalOperationPolicies();
    for (const [operation, metadata] of policies) {
        const maxRequestBodyBytes = metadata.maxRequestBodyBytes;
        if (maxRequestBodyBytes === undefined) continue;

        const { method, path: operationPath } = canonicalOperationHttpLocation(operation);
        const route = CONTROL_API_OPERATIONS_PATH + operationPath;
        const incoming = makeRequest(method, route, { padding: "x".repeat(maxRequestBodyBytes) });
        const response = responseRecorder();
        let wasCalled = false;

        await didHandleAutoDevelopmentOperationsRequest(
            incoming,
            response,
            route,
            { actor: "operator", role: "operator" },
            {
                cli: operationsCli,
                fetch: async () => {
                    wasCalled = true;
                    return Response.json({ ok: true });
                }
            }
        );

        assert.equal(response.statusCode, 413, operation);
        assert.equal((responseBody(response)?.error as { readonly code?: string }).code, "autodev_control_api_payload_too_large", operation);
        assert.equal(wasCalled, false, operation + " is rejected before its handler executes");
    }
});

test("canonical input-schema body limits are enforced for MCP tools/call requests", async () => {
    const maxRequestBodyBytes = 256;
    const input = registerAutoDevelopmentOperationPolicy(z.object({ note: z.string() }).strict(), {
        requiredRole: "operator",
        maxRequestBodyBytes
    });
    const cli = Cli.create("operations").command("record-note", {
        options: input,
        output: z.object({ ok: z.boolean() }).strict(),
        run: () => ({ ok: true })
    });
    const route = CONTROL_API_OPERATIONS_PATH + "/mcp";

    const oversizedEnvelope = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "record-note", arguments: { note: "x".repeat(maxRequestBodyBytes) } }
    };
    const oversizedArgumentBytes = Buffer.byteLength(JSON.stringify(oversizedEnvelope.params.arguments), "utf8");
    const oversizedEnvelopeBytes = Buffer.byteLength(JSON.stringify(oversizedEnvelope), "utf8");
    assert.ok(oversizedArgumentBytes > maxRequestBodyBytes && oversizedEnvelopeBytes < 65_536);

    const oversizedResponse = responseRecorder();
    const oversizedAudit: AutoDevelopmentOperationAudit[] = [];
    let wasOversizedCalled = false;
    await didHandleAutoDevelopmentOperationsRequest(
        makeRequest("POST", route, oversizedEnvelope),
        oversizedResponse,
        route,
        { actor: "operator", role: "operator" },
        {
            cli,
            fetch: async () => {
                wasOversizedCalled = true;
                return Response.json({ ok: true });
            },
            audit: (record) => {
                oversizedAudit.push(record);
            }
        }
    );

    assert.equal(oversizedResponse.statusCode, 413);
    assert.equal((responseBody(oversizedResponse)?.error as { readonly code?: string }).code, "autodev_control_api_payload_too_large");
    assert.equal(
        (responseBody(oversizedResponse)?.error as { readonly message?: string }).message,
        `Control API body exceeds ${maxRequestBodyBytes} bytes.`
    );
    assert.equal(wasOversizedCalled, false, "oversized MCP tool call is rejected before handler execution");
    assert.equal(oversizedAudit[0]?.outcome, "error");
    assert.equal(oversizedAudit[0]?.reason, "autodev_control_api_payload_too_large");

    // Viewer rejection must run before the per-operation argument cap.
    const viewerResponse = responseRecorder();
    const viewerAudit: AutoDevelopmentOperationAudit[] = [];
    let wasViewerCalled = false;
    await didHandleAutoDevelopmentOperationsRequest(
        makeRequest("POST", route, oversizedEnvelope),
        viewerResponse,
        route,
        { actor: "viewer", role: "viewer" },
        {
            cli,
            fetch: async () => {
                wasViewerCalled = true;
                return Response.json({ ok: true });
            },
            audit: (record) => {
                viewerAudit.push(record);
            }
        }
    );
    assert.equal(viewerResponse.statusCode, 403);
    assert.equal((responseBody(viewerResponse)?.error as { readonly code?: string }).code, "autodev_control_api_forbidden");
    assert.equal(wasViewerCalled, false);
    assert.equal(viewerAudit[0]?.outcome, "denied");

    // JSON-RPC envelope overhead does not count against per-operation maxRequestBodyBytes.
    const allowedEnvelope = {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
            name: "record-note",
            _meta: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
            arguments: { note: "x".repeat(maxRequestBodyBytes - 20) }
        }
    };
    const allowedArgumentBytes = Buffer.byteLength(JSON.stringify(allowedEnvelope.params.arguments), "utf8");
    const allowedEnvelopeBytes = Buffer.byteLength(JSON.stringify(allowedEnvelope), "utf8");
    assert.ok(allowedArgumentBytes <= maxRequestBodyBytes, "arguments stay within per-operation limit");
    assert.ok(allowedEnvelopeBytes > maxRequestBodyBytes && allowedEnvelopeBytes < 65_536, "envelope exceeds per-operation limit");

    const allowedResponse = responseRecorder();
    let forwardedRequest: Request | undefined;
    await didHandleAutoDevelopmentOperationsRequest(
        makeRequest("POST", route, allowedEnvelope),
        allowedResponse,
        route,
        { actor: "operator", role: "operator" },
        {
            cli,
            fetch: async (request) => {
                forwardedRequest = request;
                return Response.json({ ok: true });
            }
        }
    );

    assert.equal(allowedResponse.statusCode, 200, allowedResponse.body);
    assert.deepEqual(await forwardedRequest?.json(), allowedEnvelope);

    // The 65,536-byte limit still bounds the full JSON-RPC envelope even when arguments are small.
    const hugeEnvelope = {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
            name: "record-note",
            _meta: { padding: "p".repeat(65_536) },
            arguments: { note: "ok" }
        }
    };
    assert.ok(Buffer.byteLength(JSON.stringify(hugeEnvelope.params.arguments), "utf8") <= maxRequestBodyBytes);
    assert.ok(Buffer.byteLength(JSON.stringify(hugeEnvelope), "utf8") > 65_536);

    const hugeResponse = responseRecorder();
    let wasHugeCalled = false;
    await didHandleAutoDevelopmentOperationsRequest(
        makeRequest("POST", route, hugeEnvelope),
        hugeResponse,
        route,
        { actor: "operator", role: "operator" },
        {
            cli,
            fetch: async () => {
                wasHugeCalled = true;
                return Response.json({ ok: true });
            }
        }
    );
    assert.equal(hugeResponse.statusCode, 413);
    assert.equal((responseBody(hugeResponse)?.error as { readonly code?: string }).code, "autodev_control_api_payload_too_large");
    assert.equal(wasHugeCalled, false);
});

test("the Control API streams Incur MCP responses without buffering", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/mcp";
    const incoming = makeRequest("POST", route);
    Object.assign(incoming.headers, {
        accept: "application/json, text/event-stream",
        "x-autodev-actor": "operator"
    });
    const response = responseRecorder();
    const encoder = new TextEncoder();
    const streamTail = Promise.withResolvers<void>();
    const firstChunk = "event: message\n";
    const secondChunk = 'data: {"jsonrpc":"2.0","id":1}\n\n';
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(firstChunk));
            void streamTail.promise.then(() => {
                controller.enqueue(encoder.encode(secondChunk));
                controller.close();
                return true;
            });
        }
    });

    const pending = didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "operator", role: "operator" },
        { cli: operationsCli, fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }) }
    );
    const nextTurn = Promise.withResolvers<void>();
    setImmediate(nextTurn.resolve);
    await nextTurn.promise;
    const bytesBeforeStreamClose = response.body;
    streamTail.resolve();
    await pending;

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-type"], "text/event-stream");
    assert.equal(bytesBeforeStreamClose, firstChunk, "the first event is forwarded before the MCP stream ends");
    assert.equal(response.body, firstChunk + secondChunk);
});

test("the Control API aborts Incur execution when the client disconnects", async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/update-provider-routing";
    const incoming = makeRequest("PATCH", route, { provider: "codex", enabled: false });
    const response = responseRecorder();
    let forwardedSignal: AbortSignal | undefined;
    const requestStarted = Promise.withResolvers<void>();

    const pending = didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "operator", role: "operator" },
        {
            cli: operationsCli,
            fetch: async (request) => {
                forwardedSignal = request.signal;
                requestStarted.resolve();
                await new Promise<void>((resolve) => {
                    request.signal.addEventListener("abort", () => resolve(), { once: true });
                });
                return Response.json({ ok: true });
            }
        }
    );

    await requestStarted.promise;
    response.emit("close");
    await pending;

    assert.equal(forwardedSignal?.aborted, true);
    assert.equal(response.statusCode, 0, "the gateway does not write to a disconnected client");
});

test("Incur handlers can stop cooperatively from the Control API request signal", { timeout: 10_000 }, async () => {
    const route = CONTROL_API_OPERATIONS_PATH + "/wait-for-disconnect";
    const requestStarted = Promise.withResolvers<void>();
    const handlerStopped = Promise.withResolvers<void>();
    let isHandlerObservedAbort = false;
    const cli = Cli.create("operations").command("wait-for-disconnect", {
        description: "Wait for the HTTP request to abort.",
        options: z.object({}).strict(),
        output: z.object({ aborted: z.boolean() }).strict(),
        mcp: { annotations: { readOnlyHint: true } },
        run: async ({ request }) => {
            assert.ok(request, "Incur provides its inbound HTTP Request to the canonical handler");
            requestStarted.resolve();
            if (request.signal.aborted) handlerStopped.resolve();
            else request.signal.addEventListener("abort", () => handlerStopped.resolve(), { once: true });
            await handlerStopped.promise;
            isHandlerObservedAbort = request.signal.aborted;
            return { aborted: isHandlerObservedAbort };
        }
    });
    const openApiPath = Openapi.fromCli(cli).paths?.["/wait-for-disconnect"];
    assert.ok(openApiPath, "Incur generates the HTTP path from the canonical command");
    const method = "get" in openApiPath ? "GET" : "POST";
    const incoming = makeRequest(method, route, method === "GET" ? undefined : {});
    const response = responseRecorder();

    const pending = didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        route,
        { actor: "operator", role: "operator" },
        { cli, fetch: (request) => cli.fetch(request) }
    );

    await requestStarted.promise;
    response.emit("close");
    await pending;

    assert.equal(isHandlerObservedAbort, true);
    assert.equal(response.statusCode, 0, "the gateway never writes an aborted operation to a disconnected client");
});

test("provider catalogs use authenticated Incur operations", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-provider-catalog-"));
    const temporaryDirectory = createShortTemporaryDirectory("pcat-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = localIpcEndpoint(temporaryDirectory, `xacpx-${randomUUID().slice(0, 8)}.sock`);
    const previousSocket = process.env.XACPX_ORCHESTRATION_SOCKET;
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        discoveryOnly: true,
        manager: createScriptedAcpManager(async () => "unused"),
        readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
        readModelCatalog: readControlApiModelCatalog
    });
    process.env.XACPX_ORCHESTRATION_SOCKET = socketPath;

    try {
        await withControlApiConfig(async () => {
            const operations = [
                [CONTROL_API_PROVIDERS_OPERATION_NAME, "autodev-control-providers-v5"],
                [CONTROL_API_PROVIDER_MODELS_OPERATION_NAME, "autodev-control-provider-model-discovery-v2"],
                [CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME, "autodev-control-provider-versions-v1"]
            ] as const;
            for (const [operation, schema] of operations) {
                const route = `${CONTROL_API_OPERATIONS_PATH}/${operation}`;
                const request = makeRequest("GET", route);
                Object.assign(request.headers, {
                    authorization: `Bearer ${SERVICE_TOKEN}`,
                    "x-autodev-actor": "viewer"
                });
                const response = responseRecorder();

                await didHandleControlApiRequest(request, response, route, { repositoryRoot: REPOSITORY_ROOT, codexHome });

                assert.equal(response.statusCode, 200, `${operation} is available to an authenticated viewer: ${response.body}`);
                const body = responseBody(response);
                assert.equal(body?.ok, true);
                assert.equal((body?.data as { readonly schema?: string }).schema, schema);
            }
        });
    } finally {
        if (previousSocket === undefined) delete process.env.XACPX_ORCHESTRATION_SOCKET;
        else process.env.XACPX_ORCHESTRATION_SOCKET = previousSocket;
        await orchestration.close();
        rmSync(codexHome, { recursive: true, force: true });
        rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});
