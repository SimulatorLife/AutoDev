import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME, CONTROL_API_OPERATIONS_PATH } from "@simulatorlife/autodev-core";

import { getControlApiProviderModelDiscoverySnapshot, setControlApiProviderModelDiscoverySource } from "../src/control-api/model-catalog.ts";
import { resetOperationHistoryForTests } from "../src/control-api/operation-audit.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { type RouterPersistence,setDefaultPersistenceManager } from "../src/router/persistence/index.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MODEL = "gpt-6-luna";
const SERVICE_TOKEN = "model-enablement-test-service-token";
const NAME_COLLATOR = new Intl.Collator("en");

async function runCli(cli: ReturnType<typeof createAutoDevelopmentCli>, arguments_: string[]): Promise<{ exitCode: number; output: string }> {
    const chunks: string[] = [];
    let exitCode = 0;
    await cli.serve(arguments_, {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    return { exitCode, output: chunks.join("") };
}

async function mcpRequest(cli: ReturnType<typeof createAutoDevelopmentCli>, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify(body)
        })
    );
    assert.equal(response.status, 200);
    return (await response.json()) as Record<string, unknown>;
}

function operationData(result: unknown): Record<string, unknown> {
    assert.ok(result && typeof result === "object");
    const envelope = result as Record<string, unknown>;
    const data = envelope.data ?? envelope;
    assert.ok(data && typeof data === "object");
    return data as Record<string, unknown>;
}

function normalizedResponse(result: Record<string, unknown>): Record<string, unknown> {
    const reconciliation = result.reconciliation as Record<string, unknown>;
    const status = reconciliation.status as Record<string, unknown>;
    return {
        ...result,
        reconciliation: {
            ...reconciliation,
            status: { ...status, lastApplyAt: null, lastObservationAt: null },
            history: []
        }
    };
}

test("model enablement is one operator operation across CLI, MCP, and the Control API", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    const previousDiscovery = getControlApiProviderModelDiscoverySnapshot();
    const previousDiscoveryStatus = ROUTING_POLICY.providerDiscoveryStatus("codex");
    const previousModels = ROUTING_POLICY.discoveredModels()
        .filter((entry) => entry.provider === "codex")
        .map(({ id, displayName, routeability }) => ({ id, displayName, routeability }));
    const previousEnabled = ROUTING_POLICY.isModelEnabled("codex", MODEL);
    const model = { id: MODEL, displayName: null, routeability: { status: "supported" as const } };
    let restoreModelEnablement: (() => void) | null = null;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);

    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_VIEWERS = "viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "operator";

    try {
        setControlApiProviderModelDiscoverySource(() => ({
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                {
                    provider: "codex",
                    discovery: {
                        status: "observed",
                        source: "fixture provider listing",
                        observedAt: "2026-12-11T00:00:00.000Z",
                        lastAttemptAt: "2026-12-11T00:00:00.000Z",
                        models: [model]
                    }
                }
            ]
        }));
        ROUTING_POLICY.setDiscoveredProviderModels("codex", [model]);
        restoreModelEnablement = ROUTING_POLICY.setModelEnabled("codex", MODEL, previousEnabled);
        assert.ok(restoreModelEnablement, "the test model is available for the codex route");

        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "model-enablement-parity-test"
        };
        const cli = createAutoDevelopmentCli({ environment, operatorActor: "operator" });

        const openapiResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
        assert.equal(openapiResponse.status, 200);
        const openapi = (await openapiResponse.json()) as {
            readonly paths?: Record<string, Record<string, unknown>>;
        };
        const operationPath = `/${CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME}`;
        const operationPathItem = openapi.paths?.[operationPath];
        assert.ok(operationPathItem?.patch, "OpenAPI exposes model enablement as PATCH");
        assert.equal(operationPathItem.get, undefined);

        const listed = await mcpRequest(cli, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
        const tools = ((listed.result as Record<string, unknown>).tools ?? []) as Array<Record<string, unknown>>;
        const tool = tools.find((candidate) => candidate.name === CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME);
        assert.ok(tool, "operator MCP inventory contains model enablement");
        const inputSchema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
        assert.deepEqual(Object.keys(inputSchema.properties ?? {}).toSorted(NAME_COLLATOR.compare), [
            "enabled",
            "model",
            "provider"
        ]);
        assert.deepEqual([...(inputSchema.required ?? [])].toSorted(NAME_COLLATOR.compare), ["enabled", "model", "provider"]);
        assert.equal((tool.annotations as Record<string, unknown>)?.readOnlyHint, false);

        const help = await runCli(cli, [CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME, "--help"]);
        assert.equal(help.exitCode, 0, help.output);
        assert.match(help.output, /--provider/u);
        assert.match(help.output, /--model/u);
        assert.match(help.output, /--enabled/u);

        const runCliOperation = async (): Promise<Record<string, unknown>> => {
            resetOperationHistoryForTests();
            assert.ok(ROUTING_POLICY.setModelEnabled("codex", MODEL, true));
            const result = await runCli(cli, [
                CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
                "--provider",
                "Codex",
                "--model",
                MODEL,
                "--enabled",
                "false",
                "--json"
            ]);
            assert.equal(result.exitCode, 0, result.output);
            return operationData(JSON.parse(result.output));
        };

        const runMcpOperation = async (): Promise<Record<string, unknown>> => {
            resetOperationHistoryForTests();
            assert.ok(ROUTING_POLICY.setModelEnabled("codex", MODEL, true));
            const result = await mcpRequest(cli, {
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                    name: CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
                    arguments: { provider: "Codex", model: MODEL, enabled: false }
                }
            });
            const content = ((result.result as Record<string, unknown>).content ?? []) as Array<Record<string, unknown>>;
            const text = content.find((item) => item.type === "text")?.text;
            assert.equal(typeof text, "string");
            return JSON.parse(text as string) as Record<string, unknown>;
        };

        const runHttpOperation = async (actor: string, body: Record<string, unknown>) => {
            const route = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME}`;
            const request = makeRequest("PATCH", route, body);
            Object.assign(request.headers, {
                authorization: `Bearer ${SERVICE_TOKEN}`,
                "x-autodev-actor": actor
            });
            const response = responseRecorder();
            await didHandleControlApiRequest(request, response, route, {
                repositoryRoot: REPOSITORY_ROOT,
                operationsCliFactory: (operationEnvironment, controlActor) =>
                    createAutoDevelopmentCli({
                        environment: operationEnvironment,
                        operatorActor: controlActor.role === "operator" ? controlActor.actor : null
                    })
            });
            return response;
        };

        const cliResult = await runCliOperation();
        const mcpResult = await runMcpOperation();
        resetOperationHistoryForTests();
        assert.ok(ROUTING_POLICY.setModelEnabled("codex", MODEL, true));
        const httpResponse = await runHttpOperation("operator", { provider: "Codex", model: MODEL, enabled: false });
        assert.equal(httpResponse.statusCode, 200, httpResponse.body);
        const httpResult = operationData(responseBody(httpResponse));

        assert.deepEqual(normalizedResponse(cliResult), normalizedResponse(mcpResult));
        assert.deepEqual(normalizedResponse(cliResult), normalizedResponse(httpResult));

        resetOperationHistoryForTests();
        assert.ok(ROUTING_POLICY.setModelEnabled("codex", MODEL, true));
        const viewerResponse = await runHttpOperation("viewer", { provider: "codex", model: MODEL, enabled: false });
        assert.equal(viewerResponse.statusCode, 403);
        assert.equal(ROUTING_POLICY.isModelEnabled("codex", MODEL), true);

        resetOperationHistoryForTests();
        const invalidResponse = await runHttpOperation("operator", { provider: "codex", model: MODEL, enabled: false, extra: true });
        assert.equal(invalidResponse.statusCode, 400);
        assert.equal(ROUTING_POLICY.isModelEnabled("codex", MODEL), true);
    } finally {
        restoreModelEnablement?.();
        setControlApiProviderModelDiscoverySource(previousDiscovery ? () => previousDiscovery : null);
        ROUTING_POLICY.setDiscoveredProviderModels("codex", previousModels, { status: previousDiscoveryStatus });
        setDefaultPersistenceManager(originalPersistence);
        resetOperationHistoryForTests();
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previousViewers;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }
});
