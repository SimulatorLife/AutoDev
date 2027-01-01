import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {
    CONTROL_API_AGENT_DETAIL_OPERATION_NAME,
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_AGENTS_SCHEMA_ID,
    CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_HOOKS_SCHEMA_ID,
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCP_RUNTIME_OPERATION_NAME,
    CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_PERMISSIONS_OPERATION_NAME,
    CONTROL_API_PERMISSIONS_SCHEMA_ID,
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_RESET_OPERATION_NAME,
    CONTROL_API_ROUTING_OPERATION_NAME,
    CONTROL_API_ROUTING_SCHEMA_ID,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    CONTROL_API_TOOLS_OPERATION_NAME,
    CONTROL_API_WORKSPACES_SCHEMA_ID,
    controlApiAllocationSchema,
    controlApiModelsResponseSchema,
    type ControlApiProviderHealth,
    type ControlApiProviderModelDiscovery,
    controlApiProviderModelsResponseSchema,
    type ControlApiProvidersResponse,
    controlApiRoutingResponseSchema,
    LOCAL_CONTROL_API_ACTOR,
    PROVIDER_ROLES,
    type ProviderRoleAssignment
} from "@simulatorlife/autodev-core";
import { GithubActionsAdapter, RuleSyncRepository } from "@simulatorlife/autodev-data";
import { parseRuleSyncSubagent } from "@simulatorlife/autodev-data/rulesync-subagents";
import { CONTROL_API_PATHS, type ControlApiRequestOptions, didHandleControlApiRequest } from "@simulatorlife/autodev-runtime/control-api";
import { githubWorkflowsView, setGithubActionsAdapterForTests } from "@simulatorlife/autodev-runtime/control-api/github";
import { setControlApiLiveAgentCountsSource } from "@simulatorlife/autodev-runtime/control-api/live-agent-source";
import { setControlApiProviderHealthSource } from "@simulatorlife/autodev-runtime/control-api/provider-health";
import { getDefaultConcurrencyManager } from "@simulatorlife/autodev-runtime/router/concurrency";
import { type RouterPersistence, setDefaultPersistenceManager } from "@simulatorlife/autodev-runtime/router/persistence";
import { ROUTES, ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { getFinishedSpans, resetTelemetryExporter, setTelemetryExporter } from "@simulatorlife/autodev-runtime/router/telemetry";
import {
    type ExecutionContract,
    getDefaultExecutionContract,
    setExecutionContractForTests
} from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { SHARED_XACPX_SESSION_MANAGER } from "@simulatorlife/autodev-runtime/xacpx/http";

import { modelResource, readControlApiModelCatalog, setControlApiProviderModelDiscoverySource } from "../../runtime/src/control-api/model-catalog.ts";
import {
    readControlApiProviderCatalogSnapshot,
    readControlApiProvidersView,
    setControlApiProviderQuotaAxiSource
} from "../../runtime/src/control-api/provider-catalog.ts";
import {
    createProviderRoutingRpcHandler,
    setControlApiProviderCheckSource,
    updateProviderLimits
} from "../../runtime/src/control-api/provider-routing-mutations.ts";
import { createAutoDevelopmentCli } from "../../runtime/src/operations/autodev.ts";
import { ProviderModelDiscoveryService } from "../../runtime/src/providers/model-discovery.ts";
import {
    PROVIDER_LIMITS_UPDATE_RPC_METHOD,
    providerLimitsUpdateRpcSchema,
    ProviderRoutingMutationError
} from "../../runtime/src/shared/provider-routing-contract.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../../runtime/src/shared/short-temporary-directory.ts";
import { XacpxOrchestrationError } from "../../runtime/src/xacpx/orchestration-client.ts";
import { startXacpxOrchestrationIpcServer } from "../../runtime/src/xacpx/orchestration-ipc.ts";
import { temporaryDirectory } from "../../runtime/tests/support/temporary-directory.ts";
import { useNonDelegatingContract } from "./non-delegating-contract.ts";

// Disabling a role is a priority, not a boolean: `disabled` is a member of
// the priority enum so a role cannot hold a priority and be disabled at once.
const STRING_COLLATOR = new Intl.Collator("en");
const DISABLE_SUBAGENT_BODY = { priority: "disabled", model: null } as const;
const GITHUB_WORKFLOWS_CONTROL_PATH = `${CONTROL_API_PATHS.operations}/get-github-workflows`;
const AGENTS_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/get-agents`;
const PROVIDERS_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`;
const AGENT_DETAIL_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_AGENT_DETAIL_OPERATION_NAME}`;
const AGENT_ENABLEMENT_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME}`;
const CONCURRENCY_UPDATE_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME}`;
const PROVIDER_REFRESH_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME}`;
const PROVIDER_ROUTING_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/update-provider-routing`;
const PROVIDER_LIMITS_UPDATE_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME}`;
const PROVIDER_HOST_UPDATE_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME}`;
const PROVIDERS_RESET_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PROVIDERS_RESET_OPERATION_NAME}`;
const MODEL_ENABLEMENT_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME}`;
const HOOKS_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/get-hooks`;
const PERMISSIONS_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PERMISSIONS_OPERATION_NAME}`;
const ROUTING_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_ROUTING_OPERATION_NAME}`;
const EVALUATIONS_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`;
const TOOLS_CATALOG_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_TOOLS_OPERATION_NAME}`;
const MCP_CATALOG_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`;
const MCP_RUNTIME_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_MCP_RUNTIME_OPERATION_NAME}`;
const PROMPTS_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PROMPTS_OPERATION_NAME}`;
const PROMPT_DETAIL_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PROMPT_DETAIL_OPERATION_NAME}`;
const PROMPT_VERSIONS_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME}`;
const PROMPT_VERSION_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_PROMPT_VERSION_OPERATION_NAME}`;
const SKILLS_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_SKILLS_OPERATION_NAME}`;
const SKILL_CONTENT_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_SKILL_CONTENT_OPERATION_NAME}`;

interface GithubWorkflowRow {
    readonly id: string;
    readonly actionsState: string;
    readonly actionsWorkflowId: number | null;
    readonly recentRunsCount: number | null;
    readonly lastRunStatus: string | null;
    readonly lastRunConclusion: string | null;
    readonly schedules: string[];
}

const ENV_KEYS = [
    "AUTODEV_CONTROL_API_TOKEN",
    "AUTODEV_CONTROL_VIEWERS",
    "AUTODEV_CONTROL_OPERATORS",
    "AUTODEV_MEMORY_DATABASE_URL",
    "AUTODEV_MEMORY_READ_GLOBAL",
    "AUTODEV_MEMORY_READ_TASK_HISTORY",
    "AUTODEV_GITHUB_TOKEN",
    "AUTODEV_GITHUB_REPOSITORY",
    "AUTODEV_WORKSPACES_FILE",
    "GITHUB_REPOSITORY",
    "CLICKHOUSE_URL"
] as const;
const SERVICE_TOKEN = "unit-test-secret-token-0123456789abcdef";
const telemetryExporter = new InMemorySpanExporter();
setTelemetryExporter(telemetryExporter);

function saveEnvironment(): Record<string, string | undefined> {
    return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnvironment(saved: Record<string, string | undefined>): void {
    for (const key of ENV_KEYS) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

function configure(): void {
    delete process.env.AUTODEV_GITHUB_TOKEN;
    delete process.env.AUTODEV_GITHUB_REPOSITORY;
    delete process.env.AUTODEV_WORKSPACES_FILE;
    delete process.env.GITHUB_REPOSITORY;
    delete process.env.AUTODEV_MEMORY_DATABASE_URL;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_VIEWERS = "viewer-a";
    process.env.AUTODEV_CONTROL_OPERATORS = "operator-a";
}

function seedConsumerWorkspaceCatalog(): string {
    const workspaces = [
        { id: "SimulatorLife/AutoDev", baseBranch: "main", enabled: true, agentRoles: null },
        { id: "acme-org/web-app", baseBranch: "main", enabled: true, agentRoles: null }
    ];
    const directory = mkdtempSync(join(tmpdir(), "autodev-control-workspaces-"));
    const catalogPath = join(directory, "workspaces.json");
    writeFileSync(
        catalogPath,
        JSON.stringify(
            {
                schema: "autodev-workspaces-v1",
                workspaces: workspaces.map((entry) => ({
                    id: entry.id,
                    baseBranch: entry.baseBranch ?? "main",
                    enabled: entry.enabled ?? true,
                    agentRoles: entry.agentRoles ?? null
                }))
            },
            null,
            2
        ),
        "utf8"
    );
    process.env.AUTODEV_WORKSPACES_FILE = catalogPath;
    return directory;
}

/**
The Control API handler consumes this IncomingMessage-shaped Readable so body
collection and lifecycle listeners use Node's real stream contract.
*/
function makeRequest(
    method: string,
    url: string,
    options: {
        actor?: string;
        token?: string;
        body?: unknown;
        roleHeader?: string;
    } = {}
) {
    const headers: Record<string, string> = { host: "127.0.0.1" };
    if (options.token !== "") headers.authorization = "Bearer " + (options.token ?? SERVICE_TOKEN);
    if (options.actor) headers["x-autodev-actor"] = options.actor;
    if (options.roleHeader) headers["x-autodev-role"] = options.roleHeader;
    let body = Buffer.alloc(0);
    if (options.body !== undefined) {
        headers["content-type"] = "application/json";
        body = Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body));
    }
    return Object.assign(Readable.from(body.length > 0 ? [body] : []), {
        method,
        url,
        headers,
        socket: { remoteAddress: "127.0.0.1" }
    });
}

function makeResponse() {
    const chunks: Buffer[] = [];
    const headers: Record<string, string> = {};
    const response = new Writable({
        write(chunk, _encoding, callback) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            callback();
        }
    }) as Writable & {
        statusCode: number;
        body: string;
        headers: Record<string, string>;
        headersSent: boolean;
        setHeader(name: string, value: string): void;
        writeHead(status: number, values: Record<string, string>): void;
    };
    response.statusCode = 0;
    response.body = "";
    response.headers = headers;
    response.headersSent = false;
    response.setHeader = (name, value) => {
        headers[name.toLowerCase()] = value;
    };
    response.writeHead = (status, values) => {
        response.statusCode = status;
        Object.assign(headers, Object.fromEntries(Object.entries(values).map(([key, value]) => [key.toLowerCase(), value])));
        response.headersSent = true;
    };
    response.once("finish", () => {
        response.body = Buffer.concat(chunks).toString("utf8");
    });
    return response;
}

/**
One Control API call's options.

The request's own fields and the runtime's host options travel together
because every call needs both, and the two halves never share a name.
*/
interface ControlApiCallOptions extends ControlApiRequestOptions {
    readonly actor?: string;
    readonly token?: string;
    readonly body?: unknown;
    readonly roleHeader?: string;
}

async function call(method: string, url: string, options: ControlApiCallOptions = {}) {
    const { actor, token, body, roleHeader, ...runtimeOptions } = options;
    const requestOptions = {
        ...(actor !== undefined && { actor }),
        ...(token !== undefined && { token }),
        ...(body !== undefined && { body }),
        ...(roleHeader !== undefined && { roleHeader })
    };
    const response = makeResponse();
    const pathname = new URL(url, "http://127.0.0.1").pathname;
    const previousPlaytestRole = process.env.AUTODEV_PLAYTEST_ROLE;
    const isOperationRequest = pathname.startsWith(CONTROL_API_PATHS.operations + "/");
    if (isOperationRequest && previousPlaytestRole === undefined) process.env.AUTODEV_PLAYTEST_ROLE = "playtest-analyst";

    try {
        const handled = await didHandleControlApiRequest(makeRequest(method, url, requestOptions) as any, response as any, pathname, runtimeOptions);
        if (response.writableEnded && !response.writableFinished) {
            await new Promise<void>((resolve) => response.once("finish", resolve));
        }
        return {
            handled,
            response,
            body: response.body ? JSON.parse(response.body) : null
        };
    } finally {
        if (previousPlaytestRole === undefined) delete process.env.AUTODEV_PLAYTEST_ROLE;
        else process.env.AUTODEV_PLAYTEST_ROLE = previousPlaytestRole;
    }
}

async function callToolsCatalog(options: ControlApiCallOptions = {}) {
    const operation = await call("GET", TOOLS_CATALOG_OPERATION_PATH, options);
    return { ...operation, body: operation.body?.data ?? null };
}

async function callMcpCatalog(options: ControlApiCallOptions = {}) {
    const operation = await call("GET", MCP_CATALOG_OPERATION_PATH, options);
    return { ...operation, body: operation.body?.data ?? null };
}

async function callIncurReadOperation(path: string, query: Readonly<Record<string, string | number>>, options: ControlApiCallOptions = {}) {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) search.set(name, String(value));
    const route = `${path}${search.size > 0 ? `?${search.toString()}` : ""}`;
    const operation = await call("GET", route, options);
    return { ...operation, body: operation.body?.ok === true ? operation.body.data : operation.body };
}

async function callAgentDetail(role: string, options: ControlApiCallOptions = {}) {
    return callIncurReadOperation(AGENT_DETAIL_OPERATION_PATH, { role }, options);
}

async function callAgentEnablementOperation(role: string, actor: string, body: Record<string, unknown>) {
    const operation = await call("PATCH", AGENT_ENABLEMENT_OPERATION_PATH, { actor, body: { role, ...body } });
    return { ...operation, body: operation.body?.data ?? operation.body };
}

async function callIncurMutationOperation(path: string, method: "PATCH" | "POST", options: ControlApiCallOptions = {}) {
    const operation = await call(method, path, options);
    return { ...operation, body: operation.body?.data ?? operation.body };
}

const PROVIDER_ROUTING_INVENTORY = {
    observedAt: "2026-12-12T00:00:00.000Z",
    role: "orchestrator",
    scope: "orchestrator" as const,
    roleEnabled: true,
    selection: null,
    providers: []
};

const PROVIDER_ROUTING_OPERATIONS_CLI_FACTORY: NonNullable<ControlApiRequestOptions["operationsCliFactory"]> = (environment, actor) =>
    createAutoDevelopmentCli({
        environment: {
            ...environment,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: resolvePath(import.meta.dirname, "../.."),
            AUTODEV_INTERNAL_REPO_ROOT: resolvePath(import.meta.dirname, "../.."),
            AUTODEV_XACPX_COORDINATOR_SESSION: "control-api-router-test"
        },
        operatorActor: actor.actor,
        request: async (_socketPath, method, parameters) => {
            if (method === "coordinator.register_external") return null;
            const { coordinatorSession, operatorActor, provider, ...update } = parameters;
            assert.equal(coordinatorSession, "control-api-router-test");
            assert.equal(operatorActor, actor.actor);
            const updateProviderRouting = createProviderRoutingRpcHandler(() => PROVIDER_ROUTING_INVENTORY);
            try {
                if (method === PROVIDER_LIMITS_UPDATE_RPC_METHOD) {
                    return await updateProviderLimits(providerLimitsUpdateRpcSchema.parse(parameters).limits, actor.actor);
                }
                assert.equal(method, "provider.update");
                return await updateProviderRouting({
                    provider: String(provider),
                    update,
                    operatorActor: actor.actor,
                    inventoryRole: "orchestrator"
                });
            } catch (error) {
                if (error instanceof ProviderRoutingMutationError) {
                    throw new XacpxOrchestrationError(error.code, error.message);
                }
                throw error;
            }
        }
    });

/**
The actor every provider mutation in this suite runs as.
*/
const DEFAULT_PROVIDER_OPERATION_OPTIONS: ControlApiCallOptions = { actor: "operator-a" };

/**
The provider whose limits this suite exercises.
*/
const PROVIDER_LIMITS_TARGET = "claude";

async function callProviderRoutingBody(body: unknown, options: ControlApiCallOptions = DEFAULT_PROVIDER_OPERATION_OPTIONS) {
    return callIncurMutationOperation(PROVIDER_ROUTING_OPERATION_PATH, "PATCH", {
        ...options,
        body,
        operationsCliFactory: PROVIDER_ROUTING_OPERATIONS_CLI_FACTORY
    });
}

async function callProviderRoutingOperation(
    provider: string,
    update: Record<string, unknown>,
    options: ControlApiCallOptions = DEFAULT_PROVIDER_OPERATION_OPTIONS
) {
    return callProviderRoutingBody({ provider, ...update }, options);
}

async function callProviderRoleOperation(provider: string, scope: "orchestrator" | "subagent", options: ControlApiCallOptions) {
    const { body, ...requestOptions } = options;
    const operationBody =
        typeof body === "object" && body !== null && !Array.isArray(body) ? { provider, scope, ...(body as Record<string, unknown>) } : body;
    return callProviderRoutingBody(operationBody, requestOptions);
}

async function callProviderLimitsOperation(update: Record<string, unknown>) {
    return callIncurMutationOperation(PROVIDER_LIMITS_UPDATE_OPERATION_PATH, "PATCH", {
        ...DEFAULT_PROVIDER_OPERATION_OPTIONS,
        body: { provider: PROVIDER_LIMITS_TARGET, ...update },
        operationsCliFactory: PROVIDER_ROUTING_OPERATIONS_CLI_FACTORY
    });
}

async function callProviderHostOperation(provider: string, update: Record<string, unknown>) {
    return callIncurMutationOperation(PROVIDER_HOST_UPDATE_OPERATION_PATH, "PATCH", {
        ...DEFAULT_PROVIDER_OPERATION_OPTIONS,
        body: { provider, ...update }
    });
}

async function captureAudit<T>(action: () => Promise<T>): Promise<{
    result: T;
    lines: string[];
}> {
    const original = process.stderr.write;
    const lines: string[] = [];
    process.stderr.write = ((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
    }) as typeof process.stderr.write;
    try {
        return { result: await action(), lines };
    } finally {
        process.stderr.write = original;
    }
}

/**
Persistence for a test that does not stub its own: memory only.

Every Control API mutation persists. Persisting with no manager is an
error, and the router module's manager writes
`$CODEX_HOME/codex-router-state.json`, which on a maintainer's machine is
the live router's file -- the concurrency tests once replaced it with an
empty state on every run.
*/
setDefaultPersistenceManager({
    async persistNow() {
        return true;
    }
} as unknown as RouterPersistence);

test("Control API does not turn an unavailable evaluation store into empty history", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        process.env.CLICKHOUSE_URL = "http://127.0.0.1:1";
        const result = await call("GET", EVALUATIONS_OPERATION_PATH, {
            actor: "viewer-a"
        });
        assert.equal(result.response.statusCode, 503);
        assert.equal(result.body?.error?.code, "autodev_control_evaluations_unavailable");
        assert.doesNotMatch(result.response.body, /ECONNREFUSED/u);
    } finally {
        restoreEnvironment(saved);
    }
});

test("Control API requires a service credential and rejects missing or untrusted actors", async () => {
    const saved = saveEnvironment();
    try {
        for (const key of ENV_KEYS) delete process.env[key];
        const disabled = await call("GET", PROVIDERS_OPERATION_PATH, {
            actor: "viewer-a"
        });
        assert.equal(disabled.response.statusCode, 503);

        configure();
        const noToken = await call("GET", PROVIDERS_OPERATION_PATH, {
            actor: "viewer-a",
            token: ""
        });
        assert.equal(noToken.response.statusCode, 401);

        const noActor = await call("GET", PROVIDERS_OPERATION_PATH);
        assert.equal(noActor.response.statusCode, 401);

        const unknownActor = await call("GET", PROVIDERS_OPERATION_PATH, {
            actor: "intruder"
        });
        assert.equal(unknownActor.response.statusCode, 403);
    } finally {
        restoreEnvironment(saved);
    }
});

test("Control API authenticates the local actor for canonical provider reads", async () => {
    const saved = saveEnvironment();
    const previousSocket = process.env.XACPX_ORCHESTRATION_SOCKET;
    const socketDirectory = createShortTemporaryDirectory("ctrl-local-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = join(socketDirectory, "xacpx.sock");
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        discoveryOnly: true,
        manager: SHARED_XACPX_SESSION_MANAGER,
        readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
        readModelCatalog: readControlApiModelCatalog
    });
    process.env.XACPX_ORCHESTRATION_SOCKET = socketPath;
    try {
        process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
        delete process.env.AUTODEV_CONTROL_VIEWERS;
        delete process.env.AUTODEV_CONTROL_OPERATORS;

        const local = await call("GET", PROVIDERS_OPERATION_PATH, {
            actor: LOCAL_CONTROL_API_ACTOR
        });
        assert.equal(local.response.statusCode, 200);
        assert.equal(local.body?.ok, true);
        assert.equal(local.body?.data?.schema, "autodev-control-providers-v5");

        const impersonated = await call("GET", PROVIDERS_OPERATION_PATH, {
            actor: "different-local-actor"
        });
        assert.equal(impersonated.response.statusCode, 403);

        process.env.AUTODEV_CONTROL_VIEWERS = "viewer-a";
        const localWithExternalPolicy = await call("GET", PROVIDERS_OPERATION_PATH, { actor: LOCAL_CONTROL_API_ACTOR });
        assert.equal(localWithExternalPolicy.response.statusCode, 403);
    } finally {
        if (previousSocket === undefined) delete process.env.XACPX_ORCHESTRATION_SOCKET;
        else process.env.XACPX_ORCHESTRATION_SOCKET = previousSocket;
        await orchestration.close();
        rmSync(socketDirectory, { recursive: true, force: true });
        restoreEnvironment(saved);
    }
});

test("provider model discovery is an authenticated read-only snapshot, separate from routing assignments", async () => {
    const saved = saveEnvironment();
    const priorState = ROUTING_POLICY.runtimeState();
    try {
        configure();
        setControlApiProviderModelDiscoverySource(() => ({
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
                    provider: "copilot",
                    discovery: {
                        status: "unavailable",
                        source: null,
                        lastAttemptAt: null,
                        reason: "No machine-readable model discovery adapter is configured for this provider."
                    }
                }
            ]
        }));

        const { models: result } = await readControlApiProviderCatalogSnapshot();
        const firstProvider = result.providers[0];
        const secondProvider = result.providers[1];
        assert.ok(firstProvider);
        assert.ok(secondProvider);
        assert.equal(result.schema, "autodev-control-provider-model-discovery-v2");
        assert.equal(firstProvider.discovery.status, "observed");
        assert.deepEqual(
            firstProvider.discovery.models.map((model: { id: string; routeability: { status: string } }) => [model.id, model.routeability.status]),
            [
                ["gemini-3.8-flash-low", "supported"],
                ["gpt-oss-120b-medium", "unsupported"]
            ]
        );
        assert.equal(secondProvider.discovery.status, "unavailable");
        assert.deepEqual(ROUTING_POLICY.runtimeState(), priorState);
    } finally {
        setControlApiProviderModelDiscoverySource(null);
        restoreEnvironment(saved);
    }
});

test("unobserved provider discovery publishes every known provider exactly once", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        setControlApiProviderModelDiscoverySource(null);
        const { models: result } = await readControlApiProviderCatalogSnapshot();
        assert.deepEqual(
            result.providers.map((entry: { provider: string }) => entry.provider),
            ROUTING_POLICY.providerIds()
        );
        assert.ok(result.providers.every((entry: { discovery: { status: string } }) => entry.discovery.status === "unavailable"));
    } finally {
        setControlApiProviderModelDiscoverySource(null);
        restoreEnvironment(saved);
    }
});

test("viewer reads control resources; MCP and Skills views contain configuration, not OTel history", async () => {
    const saved = saveEnvironment();
    const priorContract = getDefaultExecutionContract();
    let workspaceDirectory: string | null = null;
    const quotaAxi: NonNullable<ControlApiProvidersResponse["quotaAxi"]> = {
        generatedAt: "2026-11-13T12:00:00.000Z",
        schemaVersion: 5,
        providers: [
            {
                provider: "agy",
                windows: [{ id: "unknown", label: "Unknown", kind: "unknown" }],
                quotaSemantics: {
                    status: "unknown",
                    effectiveAvailability: [{ scope: "gemini", status: "unknown", boundedBy: [] }]
                },
                state: { status: "stale", stale: true }
            }
        ]
    };
    try {
        configure();
        workspaceDirectory = seedConsumerWorkspaceCatalog();
        setControlApiProviderQuotaAxiSource(() => quotaAxi);
        setExecutionContractForTests({
            roles: {
                default: { mcp: ["playwright"], skills: ["orchestration"] },
                reviewer: {
                    mcp: ["playwright", "custom-undeclared-mcp"],
                    skills: ["lsp-mcp-server"]
                }
            },
            providers: {}
        } as unknown as ExecutionContract);

        const providers = readControlApiProvidersView();
        assert.equal(providers.schema, "autodev-control-providers-v5");
        assert.deepEqual(providers.quotaAxi, quotaAxi);
        // Each provider's external links are its routing config's, unchanged.
        for (const provider of providers.providers) {
            const configured = ROUTING_POLICY.config.providers[provider.id]?.links;
            assert.deepEqual(provider.links, {
                usage: configured?.usage ?? null,
                documentation: configured?.documentation ?? null
            });
        }
        // Gemini's own usage page is what an operator needs for the opencli
        // Gemini provider: its limits are the site's, and the account the bridge
        // drives is the account the page shows.
        const opencliGemini = providers.providers.find((provider) => provider.id === "opencli-gemini");
        assert.ok(opencliGemini, "the opencli Gemini provider is listed");
        assert.equal(opencliGemini.links.usage, "https://gemini.google.com/usage");

        const mcps = await callMcpCatalog({
            actor: "viewer-a"
        });
        assert.equal(mcps.response.statusCode, 200);
        assert.equal(mcps.body.source, ".rulesync/mcp.jsonc");
        assert.equal(mcps.body.valid, true);
        const undeclaredCustom = mcps.body.servers.find((server: { name: string }) => server.name === "custom-undeclared-mcp");
        assert.deepEqual(undeclaredCustom, {
            name: "custom-undeclared-mcp",
            enabled: null,
            transport: "unknown",
            targetOverrides: [],
            declared: false,
            roles: ["reviewer"]
        });
        const canonicalLsp = mcps.body.servers.find((server: { name: string }) => server.name === "lsp");
        assert.ok(canonicalLsp);
        assert.equal(canonicalLsp.declared, true);
        assert.deepEqual(canonicalLsp.roles, []);
        assert.equal("mcpSummary" in mcps.body, false);
        // The catalog is a configuration read, so no row carries the Runtime's
        // observation of that server either.
        assert.equal(
            mcps.body.servers.every((server: { runtime?: unknown }) => !("runtime" in server)),
            true
        );

        // The Runtime's observations live on their own canonical operation, so the catalog
        // stays a configuration read and the two are composed by the page. With
        // no gateway ledger published there is no live evidence, and the read
        // says so rather than reporting an empty observation as a fact.
        const mcpRuntime = await callIncurReadOperation(
            MCP_RUNTIME_OPERATION_PATH,
            {},
            {
                actor: "viewer-a"
            }
        );
        assert.equal(mcpRuntime.response.statusCode, 200);
        assert.equal(mcpRuntime.body.schema, "autodev-control-mcp-runtime-v4");
        assert.equal(mcpRuntime.body.nativeTasks, null);
        assert.equal(mcpRuntime.body.nativeTaskScopes, null);
        assert.equal(mcpRuntime.body.observedServers, null);
        assert.equal(mcpRuntime.body.health, null);
        assert.deepEqual(mcpRuntime.body.servers, []);

        const skills = await callIncurReadOperation(
            SKILLS_OPERATION_PATH,
            {},
            {
                actor: "viewer-a"
            }
        );
        assert.equal(skills.response.statusCode, 200);
        assert.equal(skills.body.schema, "autodev-control-skills-v2");
        assert.equal(skills.body.valid, true);
        const lspSkill = skills.body.skills.find((skill: { name: string }) => skill.name === "lsp-mcp-server");
        assert.ok(lspSkill);
        assert.equal(lspSkill.path, ".rulesync/skills/lsp-mcp-server/SKILL.md");
        assert.match(lspSkill.description, /Use LSP/);
        assert.deepEqual(lspSkill.roles, ["reviewer"]);
        const orchestrationSkill = skills.body.skills.find((skill: { name: string }) => skill.name === "orchestration");
        assert.ok(orchestrationSkill);
        assert.deepEqual(orchestrationSkill.roles, ["default"]);
        assert.deepEqual(skills.body.unresolvedAssignments, []);
        assert.equal("bridgeUsage" in skills.body, false);

        const runtime = await call("GET", CONTROL_API_PATHS.operations + "/get-runtime-status", {
            actor: "viewer-a"
        });
        assert.equal(runtime.response.statusCode, 200);
        assert.equal(runtime.body.ok, true);
        const runtimeStatus = runtime.body.data as Record<string, unknown>;
        assert.equal("otelReceiver" in runtimeStatus, false);
        assert.equal("subagents" in runtimeStatus, false);

        const workspaces = await call("GET", CONTROL_API_PATHS.operations + "/list-workspace-catalog", {
            actor: "viewer-a"
        });
        assert.equal(workspaces.response.statusCode, 200);
        assert.equal(workspaces.body.ok, true);
        assert.equal(workspaces.body.data.schema, CONTROL_API_WORKSPACES_SCHEMA_ID);
        assert.equal(workspaces.body.data.source, "config/workspaces.json");
        assert.equal(workspaces.body.data.catalogStatus, "valid");
        assert.ok(Array.isArray(workspaces.body.data.workspaces));
        assert.equal(workspaces.body.data.totalWorkspaces, 2);
        assert.ok(workspaces.body.data.workspaces.some((workspace: { id: string }) => workspace.id === "SimulatorLife/AutoDev"));
        assert.ok(workspaces.body.data.workspaces.some((workspace: { id: string }) => workspace.id === "acme-org/web-app"));
    } finally {
        setControlApiProviderQuotaAxiSource(null);
        setExecutionContractForTests(priorContract);
        restoreEnvironment(saved);
        if (workspaceDirectory) rmSync(workspaceDirectory, { recursive: true, force: true });
    }
});

test("Control API reports per-workspace configuration health and runtime availability", async () => {
    const saved = saveEnvironment();
    let workspaceDirectory: string | null = null;
    interface WorkspaceFact {
        readonly id: string;
        readonly configuration: { readonly status: string };
        readonly runtime: {
            readonly status: string;
            readonly liveAgents?: number;
        };
    }
    try {
        configure();
        workspaceDirectory = seedConsumerWorkspaceCatalog();
        // No live source at all: the runtime has no evidence about any
        // workspace, so every workspace reads as unobserved rather than as an
        // idle zero. The two are different claims.
        setControlApiLiveAgentCountsSource(null);
        const unobserved = await call("GET", CONTROL_API_PATHS.operations + "/list-workspace-catalog", {
            actor: "viewer-a"
        });
        assert.equal(unobserved.response.statusCode, 200);
        assert.equal(unobserved.body.ok, true);
        const unobservedWorkspaces = unobserved.body.data.workspaces as WorkspaceFact[];
        assert.ok(unobservedWorkspaces.length > 0);
        for (const workspace of unobservedWorkspaces) {
            assert.equal(workspace.configuration.status, "configured");
            assert.equal(workspace.runtime.status, "not-observed");
        }

        // A registered live source answers for every workspace: the ones it
        // lists carry their count, and the ones it does not list are a measured
        // zero rather than an unknown.
        setControlApiLiveAgentCountsSource(() => ({
            count: 1,
            byRole: {},
            byProvider: {},
            byModel: {},
            byWorkspace: { "SimulatorLife/AutoDev": 1 },
            byProviderRole: {},
            byModelRole: {},
            missingProvider: 0,
            missingModel: 0
        }));
        const observed = await call("GET", CONTROL_API_PATHS.operations + "/list-workspace-catalog", {
            actor: "viewer-a"
        });
        assert.equal(observed.response.statusCode, 200);
        assert.equal(observed.body.ok, true);
        const observedWorkspaces = observed.body.data.workspaces as WorkspaceFact[];
        const active = observedWorkspaces.find((workspace) => workspace.id === "SimulatorLife/AutoDev");
        assert.equal(active?.runtime.status, "observed");
        assert.equal(active?.runtime.liveAgents, 1);
        const idle = observedWorkspaces.find((workspace) => workspace.id !== "SimulatorLife/AutoDev");
        assert.equal(idle?.runtime.status, "observed");
        assert.equal(idle?.runtime.liveAgents, 0);
    } finally {
        setControlApiLiveAgentCountsSource(null);
        restoreEnvironment(saved);
        if (workspaceDirectory) rmSync(workspaceDirectory, { recursive: true, force: true });
    }
});

test("role headers cannot grant access and viewers cannot mutate", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        const noActor = await callProviderRoleOperation("claude", "subagent", {
            roleHeader: "operator",
            body: DISABLE_SUBAGENT_BODY
        });
        assert.equal(noActor.response.statusCode, 401);

        const captured = await captureAudit(() =>
            callProviderRoleOperation("claude", "subagent", {
                actor: "viewer-a",
                body: DISABLE_SUBAGENT_BODY
            })
        );
        assert.equal(captured.result.response.statusCode, 403);
        const audit = captured.lines.map((line) => JSON.parse(line)).find((entry) => entry.schema === "autodev-control-api-audit-v1");
        assert.equal(audit.actor, "viewer-a");
        assert.equal(audit.actorVerified, true);
        assert.equal(audit.outcome, "denied");
        assert.equal(audit.reason, "operator_required");
        assert.equal(JSON.stringify(audit).includes(SERVICE_TOKEN), false);
    } finally {
        restoreEnvironment(saved);
    }
});

test("operator PATCH validates fields, persists provider state, and audits the action", async () => {
    const saved = saveEnvironment();
    let persistCalls = 0;
    let previous: ProviderRoleAssignment | null = null;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        // Captured after configure() because that is the state the PATCH actually
        // replaces, and reported as null because an unobserved assignment has no
        // JSON representation other than null.
        previous = ROUTING_POLICY.assignmentFor("claude", "subagent") ?? null;
        const malformed = await callProviderRoutingBody("not-json", { actor: "operator-a" });
        assert.equal(malformed.response.statusCode, 400);

        const extraField = await callProviderRoleOperation("claude", "subagent", {
            actor: "operator-a",
            body: { ...DISABLE_SUBAGENT_BODY, role: "subagent" }
        });
        assert.equal(extraField.response.statusCode, 400);

        const unknownProvider = await callProviderRoleOperation("unknown", "subagent", {
            actor: "operator-a",
            body: DISABLE_SUBAGENT_BODY
        });
        assert.equal(unknownProvider.response.statusCode, 404);
        assert.equal(unknownProvider.body.error.code, "autodev_control_api_unknown_provider");

        resetTelemetryExporter();
        const captured = await captureAudit(() =>
            callProviderRoleOperation("claude", "subagent", {
                actor: "operator-a",
                body: DISABLE_SUBAGENT_BODY
            })
        );
        assert.equal(captured.result.response.statusCode, 200);
        assert.equal(captured.result.body.previous, previous);
        assert.equal(captured.result.body.priority, "disabled");
        assert.equal(captured.result.body.schema, "autodev-control-provider-role-v3");
        assert.equal(captured.result.body.reconciliation.status.convergence, "converged");
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "subagent")?.priority, "disabled");
        assert.equal(persistCalls, 1);

        const audit = captured.lines.map((line) => JSON.parse(line)).find((entry) => entry.schema === "autodev-control-api-audit-v1");
        assert.equal(audit.actor, "operator-a");
        assert.equal(audit.actorRole, "operator");
        assert.equal(audit.outcome, "ok");
        assert.deepEqual(audit.changes, {
            priority: "disabled",
            model: null,
            previous
        });
        assert.equal(audit.desiredGeneration, "subagent:disabled/none");
        assert.equal(audit.observedGeneration, audit.desiredGeneration);
        assert.equal(audit.restartRequired, false);
        assert.equal(JSON.stringify(audit).includes(SERVICE_TOKEN), false);
        const mutationSpan = getFinishedSpans().find(
            (span) => span.name === "autodev.control.mutation" && span.attributes["autodev.control.outcome"] === "ok"
        );
        assert.equal(mutationSpan?.attributes["autodev.control.action"], "patch_provider_role");
        assert.equal(mutationSpan?.attributes["autodev.control.resource"], "/control/providers/claude/roles/subagent");
        assert.equal(mutationSpan?.attributes["autodev.control.outcome"], "ok");
        assert.equal(mutationSpan?.attributes["autodev.control.actor_role"], "operator");
        assert.equal(Object.hasOwn(mutationSpan?.attributes ?? {}, "actor"), false);
        assert.equal(Object.hasOwn(mutationSpan?.attributes ?? {}, "changes"), false);
    } finally {
        resetTelemetryExporter();
        if (previous) ROUTING_POLICY.setProviderAssignment("claude", "subagent", previous);
        else ROUTING_POLICY.clearProviderAssignment("claude", "subagent");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("the canonical provider refresh operation runs the Router check for an operator", async () => {
    const saved = saveEnvironment();
    const checked: string[] = [];
    try {
        configure();
        const path = PROVIDER_REFRESH_OPERATION_PATH;
        // A standalone Control API has no router to check with.
        setControlApiProviderCheckSource(null);
        const noRouter = await callIncurMutationOperation(path, "POST", {
            actor: "operator-a",
            body: { provider: "minimax" }
        });
        assert.equal(noRouter.response.statusCode, 503);
        assert.equal(noRouter.body.error.code, "autodev_control_api_provider_check_unavailable");

        setControlApiProviderCheckSource(async (provider) => {
            checked.push(provider);
            return {
                schema: "autodev-control-provider-check-v1",
                provider,
                check: {
                    at: "2026-11-07T12:00:00.000Z",
                    ok: true,
                    failureClass: null,
                    detail: "The provider answered its live probe and listed 2 model(s)."
                },
                health: null
            };
        });
        const viewer = await callIncurMutationOperation(path, "POST", { actor: "viewer-a", body: { provider: "minimax" } });
        assert.equal(viewer.response.statusCode, 403);
        const unknown = await callIncurMutationOperation(path, "POST", { actor: "operator-a", body: { provider: "nonexistent" } });
        assert.equal(unknown.response.statusCode, 404);
        const wrongMethod = await call("GET", path, { actor: "operator-a" });
        assert.equal(wrongMethod.response.statusCode, 405);
        assert.deepEqual(checked, [], "refused checks never reach the router");

        const { result: ok, lines } = await captureAudit(() =>
            callIncurMutationOperation(path, "POST", { actor: "operator-a", body: { provider: "minimax" } })
        );
        assert.equal(ok.response.statusCode, 200);
        assert.equal(ok.body.schema, "autodev-control-provider-check-v1");
        assert.equal(ok.body.check.ok, true);
        assert.deepEqual(checked, ["minimax"]);
        assert.ok(
            lines.some((line) => line.includes('"action":"check_provider"') && line.includes('"outcome":"ok"')),
            "a check is audited like every other provider write"
        );
    } finally {
        setControlApiProviderCheckSource(null);
        restoreEnvironment(saved);
    }
});

test("a provider with no delegation path cannot be assigned the orchestrator role, and the view says why", async (t) => {
    const saved = saveEnvironment();
    // Every shipped provider can delegate; this contract says MiniMax cannot.
    const restoreContract = useNonDelegatingContract("minimax");
    t.after(restoreContract);
    let persistCalls = 0;
    const previous = ROUTING_POLICY.assignmentFor("minimax", "orchestrator") ?? null;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        // A provider that declares no delegation path cannot create the child
        // agents an orchestrator needs. The Console used
        // to accept an orchestrator assignment for it and report the role as
        // enabled, and the router then refused every orchestrator request with a
        // message blaming the enable switches.
        assert.equal(ROUTING_POLICY.providerRoleCapabilityReason("minimax", "orchestrator"), "provider_cannot_delegate");

        const refused = await callProviderRoleOperation("minimax", "orchestrator", {
            actor: "operator-a",
            body: { priority: 1, model: null }
        });
        assert.equal(refused.response.statusCode, 409);
        assert.equal(refused.body.error.code, "autodev_control_api_provider_cannot_delegate");
        assert.match(refused.body.error.message, /minimax cannot serve the orchestrator role/u);
        assert.equal(persistCalls, 0, "a refused assignment is not persisted");
        assert.equal(ROUTING_POLICY.assignmentFor("minimax", "orchestrator") ?? null, previous, "and the refused assignment leaves no trace");

        // Switching the role off is still allowed: an operator may turn a role
        // off for a provider that cannot serve it.
        const disabled = await callProviderRoleOperation("minimax", "orchestrator", {
            actor: "operator-a",
            body: { priority: "disabled", model: null }
        });
        assert.equal(disabled.response.statusCode, 200);

        // The view reports the capability beside the priority, so the Console
        // never shows a priority the router will not route to.
        const view = readControlApiProvidersView();
        const minimax = view.providers.find((provider: { id: string }) => provider.id === "minimax");
        assert.ok(minimax);
        assert.equal(minimax.roles.orchestrator.canServe, false);
        assert.match(minimax.roles.orchestrator.cannotServeReason ?? "", /no delegation path/u);
        // The other roles need no delegation path, so they are unaffected.
        assert.equal(minimax.roles.subagent.canServe, true);
        assert.equal(minimax.roles.subagent.cannotServeReason, null);
    } finally {
        if (previous) ROUTING_POLICY.setProviderAssignment("minimax", "orchestrator", previous);
        else ROUTING_POLICY.clearProviderAssignment("minimax", "orchestrator");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("operator role PATCH configures and validates reasoning effort, respecting model catalogs and Antigravity fixed suffixes", async () => {
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    const previousClaude = ROUTING_POLICY.assignmentFor("claude", "subagent") ?? null;
    const previousAgy = ROUTING_POLICY.assignmentFor("antigravity-gemini", "subagent") ?? null;
    try {
        configure();
        ROUTING_POLICY.setProviderAssignment("claude", "subagent", {
            priority: 1,
            model: "sonnet"
        });
        ROUTING_POLICY.setProviderAssignment("antigravity-gemini", "subagent", {
            priority: 1,
            model: "gemini-3.8-flash-high"
        });
        // 1. Invalid reasoning effort for model (sonnet only supports low, medium, high)
        const invalidEffort = await callProviderRoleOperation("claude", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model: "sonnet", reasoningEffort: "extreme" }
        });
        assert.equal(invalidEffort.response.statusCode, 400);
        assert.equal(invalidEffort.body.error.code, "autodev_control_api_bad_body");

        // 2. Effort specified with null model is invalid
        const nullModelEffort = await callProviderRoleOperation("claude", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model: null, reasoningEffort: "high" }
        });
        assert.equal(nullModelEffort.response.statusCode, 400);

        // 3. Valid reasoning effort on Claude subagent (sonnet)
        const validPatch = await callProviderRoleOperation("claude", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model: "sonnet", reasoningEffort: "high" }
        });
        assert.equal(validPatch.response.statusCode, 200);
        assert.equal(validPatch.body.reasoningEffort, "high");
        assert.equal(validPatch.body.effectiveReasoningEffort, "high");
        assert.equal(validPatch.body.reasoningEffortInForce, true);
        assert.deepEqual(validPatch.body.supportedReasoningLevels, ["low", "medium", "high"]);
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "subagent")?.reasoningEffort, "high");

        // 4. Clearing reasoning effort with null
        const clearPatch = await callProviderRoleOperation("claude", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model: "sonnet", reasoningEffort: null }
        });
        assert.equal(clearPatch.response.statusCode, 200);
        assert.equal(clearPatch.body.reasoningEffort, null);
        assert.equal(clearPatch.body.effectiveReasoningEffort, "medium");
        assert.equal(clearPatch.body.reasoningEffortInForce, true);
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "subagent")?.reasoningEffort, undefined);

        // 5. Antigravity provider with fixed model slug (gemini-3.8-flash-high)
        const agyPatch = await callProviderRoleOperation("antigravity-gemini", "subagent", {
            actor: "operator-a",
            body: {
                priority: 1,
                model: "gemini-3.8-flash-high",
                reasoningEffort: "low"
            }
        });
        assert.equal(agyPatch.response.statusCode, 200);
        assert.equal(agyPatch.body.reasoningEffort, "low");
        assert.equal(agyPatch.body.effectiveReasoningEffort, "high");
        assert.equal(agyPatch.body.reasoningEffortInForce, false);
    } finally {
        if (previousClaude) ROUTING_POLICY.setProviderAssignment("claude", "subagent", previousClaude);
        else ROUTING_POLICY.clearProviderAssignment("claude", "subagent");
        if (previousAgy) ROUTING_POLICY.setProviderAssignment("antigravity-gemini", "subagent", previousAgy);
        else ROUTING_POLICY.clearProviderAssignment("antigravity-gemini", "subagent");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("failed persistence rolls back the in-memory provider policy", async () => {
    const saved = saveEnvironment();
    const previous = ROUTING_POLICY.assignmentFor("claude", "subagent");
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            throw new Error("disk failure");
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        const result = await callProviderRoleOperation("claude", "subagent", {
            actor: "operator-a",
            body: {
                priority: previous?.priority === "disabled" ? 1 : ("disabled" as const),
                model: null
            }
        });
        assert.equal(result.response.statusCode, 500);
        assert.deepEqual(ROUTING_POLICY.assignmentFor("claude", "subagent") ?? null, previous ?? null);
    } finally {
        if (previous) ROUTING_POLICY.setProviderAssignment("claude", "subagent", previous);
        else ROUTING_POLICY.clearProviderAssignment("claude", "subagent");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("provider enablement disables globally while preserving its roles and limits", async () => {
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        ROUTING_POLICY.setProviderLimits("claude", {
            perSession: 4,
            acrossSessions: 9
        });
        ROUTING_POLICY.setProviderAssignment("claude", "orchestrator", {
            priority: 2,
            model: "claude-opus-5-5"
        });
        ROUTING_POLICY.setProviderAssignment("claude", "subagent", {
            priority: 3,
            model: "sonnet"
        });

        const malformed = await callProviderRoutingOperation("claude", { enabled: "yes" });
        assert.equal(malformed.response.statusCode, 400);

        const extraField = await callProviderRoutingOperation("claude", { enabled: true, unexpected: true });
        assert.equal(extraField.response.statusCode, 400);

        const unknown = await callProviderRoutingOperation("nope_xyz", { enabled: false });
        assert.equal(unknown.response.statusCode, 404);

        const viewer = await callProviderRoutingOperation("claude", { enabled: false }, { actor: "viewer-a" });
        assert.equal(viewer.response.statusCode, 403);

        const disabled = await callProviderRoutingOperation("claude", { enabled: false });
        assert.equal(disabled.response.statusCode, 200);
        assert.equal(disabled.body.schema, "autodev-control-provider-enabled-v1");
        assert.equal(disabled.body.disabled, true);
        assert.equal(disabled.body.previous, false);
        assert.equal(ROUTING_POLICY.isProviderDisabled("claude"), true);
        // Disabling is provider-wide, so no role may serve a request -- but the
        // configuration the operator set must survive so re-enabling restores it.
        for (const role of PROVIDER_ROLES) {
            assert.equal(ROUTING_POLICY.isProviderEnabledForRole("claude", role), false);
        }
        assert.deepEqual(ROUTING_POLICY.limitsFor("claude"), {
            perSession: 4,
            acrossSessions: 9
        });
        assert.deepEqual(ROUTING_POLICY.assignmentFor("claude", "orchestrator"), {
            priority: 2,
            model: "claude-opus-5-5"
        });
        assert.deepEqual(ROUTING_POLICY.assignmentFor("claude", "subagent"), {
            priority: 3,
            model: "sonnet"
        });

        // "Preserved" has to mean preserved rather than unreachable: a role write
        // against a disabled provider is refused with a named reason, so the
        // Console's `mutable: false` and its "enable the provider first" message
        // describe the API rather than a convention. Without this the endpoint
        // would accept the change silently, and the operator's configuration would
        // be edited by a control the UI shows as inert.
        const roleWhileDisabled = await callProviderRoleOperation("claude", "orchestrator", {
            actor: "operator-a",
            body: { priority: 1, model: "claude-opus-5-5" }
        });
        assert.equal(roleWhileDisabled.response.statusCode, 409);
        assert.equal(roleWhileDisabled.body.error.code, "autodev_control_api_provider_disabled");
        assert.deepEqual(ROUTING_POLICY.assignmentFor("claude", "orchestrator"), {
            priority: 2,
            model: "claude-opus-5-5"
        });

        const enabled = await callProviderRoutingOperation("claude", { enabled: true });
        assert.equal(enabled.response.statusCode, 200);
        assert.equal(enabled.body.previous, true);
        assert.equal(ROUTING_POLICY.isProviderDisabled("claude"), false);
        // The preserved configuration is what makes re-enabling safe.
        assert.deepEqual(ROUTING_POLICY.limitsFor("claude"), {
            perSession: 4,
            acrossSessions: 9
        });
        assert.deepEqual(ROUTING_POLICY.assignmentFor("claude", "orchestrator"), {
            priority: 2,
            model: "claude-opus-5-5"
        });
        assert.equal(ROUTING_POLICY.isProviderEnabledForRole("claude", "orchestrator"), true);
    } finally {
        ROUTING_POLICY.setProviderEnabled("claude", true);
        ROUTING_POLICY.clearProviderLimits("claude");
        ROUTING_POLICY.clearProviderAssignment("claude", "orchestrator");
        ROUTING_POLICY.clearProviderAssignment("claude", "subagent");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("provider agent limits accept Unlimited and reject values that are not limits", async () => {
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        for (const body of [
            { perSession: 0, acrossSessions: 1 },
            { perSession: -2, acrossSessions: 1 },
            { perSession: 1.5, acrossSessions: 1 },
            { perSession: "3", acrossSessions: 1 },
            {},
            { perSession: 1, acrossSessions: 1, extra: 2 }
        ]) {
            const rejected = await callProviderLimitsOperation(body);
            assert.equal(rejected.response.statusCode, 400, `limits body ${JSON.stringify(body)} is not a limit`);
        }

        const unlimited = await callProviderLimitsOperation({ perSession: null, acrossSessions: null });
        assert.equal(unlimited.response.statusCode, 200);
        assert.equal(unlimited.body.schema, "autodev-control-provider-limits-v1");
        assert.deepEqual(unlimited.body.agentLimits, {
            perSession: null,
            acrossSessions: null
        });
        assert.deepEqual(ROUTING_POLICY.limitsFor("claude"), {
            perSession: null,
            acrossSessions: null
        });

        const bounded = await callProviderLimitsOperation({ perSession: 3, acrossSessions: 12 });
        assert.equal(bounded.response.statusCode, 200);
        assert.deepEqual(ROUTING_POLICY.limitsFor("claude"), {
            perSession: 3,
            acrossSessions: 12
        });
        assert.deepEqual(bounded.body.previous, {
            perSession: null,
            acrossSessions: null
        });

        const oneLimit = await callProviderLimitsOperation({ perSession: 4 });
        assert.equal(oneLimit.response.statusCode, 200);
        assert.deepEqual(oneLimit.body.agentLimits, { perSession: 4, acrossSessions: 12 }, "an omitted limit keeps its value");
    } finally {
        ROUTING_POLICY.clearProviderLimits("claude");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("a failed provider limits persist leaves no limits behind", async () => {
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            throw new Error("disk failure");
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        ROUTING_POLICY.clearProviderLimits("claude");
        assert.equal(ROUTING_POLICY.limitsFor("claude"), undefined);

        const result = await callProviderLimitsOperation({ perSession: 7, acrossSessions: 7 });
        assert.equal(result.response.statusCode, 500);
        assert.equal(ROUTING_POLICY.limitsFor("claude"), undefined, "a rejected limit change must not become an active limit");
    } finally {
        ROUTING_POLICY.clearProviderLimits("claude");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("a model-API provider's agent CLI host is chosen, cleared, and refused for anything else", async () => {
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        const listed = readControlApiProvidersView();
        const lattice = listed.providers.find((provider: { id: string }) => provider.id === "lattice");
        assert.ok(lattice?.modelApi);
        const latticeModelApi = lattice.modelApi;
        assert.equal(latticeModelApi.api, "openai-chat");
        assert.equal(latticeModelApi.host, "mcode", "the protocol's default host serves until the operator chooses");
        assert.equal(latticeModelApi.chosenHost, null);
        assert.deepEqual(
            latticeModelApi.hosts.map((host: { id: string; label: string }) => [host.id, host.label]),
            [["mcode", "MiniMax Code"]]
        );
        const claude = listed.providers.find((provider: { id: string }) => provider.id === "claude");
        assert.ok(claude);
        assert.equal("modelApi" in claude, false, "a provider with its own harness has no host choice");

        const chosen = await captureAudit(() => callProviderHostOperation("lattice", { host: "mcode" }));
        assert.equal(chosen.result.response.statusCode, 200);
        assert.equal(chosen.result.body.schema, "autodev-control-provider-host-v1");
        assert.equal(chosen.result.body.previous, null);
        assert.equal(chosen.result.body.modelApi.chosenHost, "mcode");
        assert.equal(ROUTING_POLICY.chosenModelApiHost("lattice"), "mcode");
        assert.equal(ROUTING_POLICY.acpExecutorFor("lattice"), "mcode");
        const audit = chosen.lines.map((line) => JSON.parse(line)).find((entry) => entry.action === "patch_provider_host");
        assert.equal(audit.outcome, "ok");

        const cleared = await callProviderHostOperation("lattice", { host: null });
        assert.equal(cleared.response.statusCode, 200);
        assert.equal(cleared.body.previous, "mcode");
        assert.equal(ROUTING_POLICY.chosenModelApiHost("lattice"), null);

        const unknown = await callProviderHostOperation("lattice", { host: "qwen" });
        assert.equal(unknown.response.statusCode, 400);
        assert.equal(unknown.body.error.code, "autodev_control_api_unknown_host");
        for (const body of [{}, { host: 3 }, { host: "mcode", extra: true }]) {
            const malformed = await callProviderHostOperation("lattice", body);
            assert.equal(malformed.response.statusCode, 400, `host body ${JSON.stringify(body)} is refused`);
        }
        const notModelApi = await callProviderHostOperation("claude", { host: "mcode" });
        assert.equal(notModelApi.response.statusCode, 409);
        assert.equal(notModelApi.body.error.code, "autodev_control_api_not_model_api_provider");
        assert.equal(ROUTING_POLICY.chosenModelApiHost("lattice"), null);
    } finally {
        ROUTING_POLICY.setModelApiHost("lattice", null);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("a failed provider host persist leaves the previous host in place", async () => {
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            throw new Error("disk failure");
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        const result = await callProviderHostOperation("lattice", { host: "mcode" });
        assert.equal(result.response.statusCode, 500);
        assert.equal(ROUTING_POLICY.chosenModelApiHost("lattice"), null, "a rejected host change must not become the active host");
    } finally {
        ROUTING_POLICY.setModelApiHost("lattice", null);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("a failed persist cannot leave behind an assignment that had none before", async () => {
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            throw new Error("disk failure");
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        ROUTING_POLICY.clearProviderAssignment("claude", "subagent");
        assert.equal(
            ROUTING_POLICY.assignmentFor("claude", "subagent"),
            undefined,
            "the rollback-under-test requires an unobserved starting assignment"
        );

        const result = await callProviderRoleOperation("claude", "subagent", {
            actor: "operator-a",
            body: { priority: "disabled", model: null }
        });
        assert.equal(result.response.statusCode, 500);
        // Restoring the prior state here means forgetting the assignment, not
        // leaving the rejected change in memory where it would keep steering
        // routing despite never having been persisted.
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "subagent"), undefined);
        assert.equal(
            ROUTING_POLICY.isProviderEnabledForRole("claude", "subagent"),
            true,
            "an unobserved assignment serves the role again after a rejected change"
        );
    } finally {
        ROUTING_POLICY.clearProviderAssignment("claude", "subagent");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("provider reset requires an operator actor and a body of exactly { confirm: true }", async () => {
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        const path = PROVIDERS_RESET_OPERATION_PATH;

        const viewer = await callIncurMutationOperation(path, "POST", {
            actor: "viewer-a",
            body: { confirm: true }
        });
        assert.equal(viewer.response.statusCode, 403);
        assert.equal(viewer.body.error.code, "autodev_control_api_forbidden");

        for (const body of [{}, { confirm: false }, { confirm: "true" }, { confirm: true, extra: 1 }, { force: true }]) {
            const rejected = await callIncurMutationOperation(path, "POST", { actor: "operator-a", body });
            assert.equal(rejected.response.statusCode, 400, `reset body ${JSON.stringify(body)} must be rejected`);
        }

        // The generated operation route accepts POST only.
        const wrongMethod = await call("GET", path, { actor: "operator-a" });
        assert.equal(wrongMethod.response.statusCode, 405);
    } finally {
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("provider reset clears only role assignments, provider disables, model disables, and provider limits, and preserves everything else", async () => {
    const saved = saveEnvironment();
    const priorState = ROUTING_POLICY.runtimeState();
    const priorDiscoveredModels = ROUTING_POLICY.discoveredModels();
    const manager = getDefaultConcurrencyManager();
    const priorConcurrencyState = manager.persistenceSnapshot();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        const staticRoutingConfig = ROUTING_POLICY.config;
        const staticProviders = structuredClone(ROUTING_POLICY.config.providers);
        ROUTING_POLICY.setDiscoveredProviderModels("claude", [
            {
                id: "sonnet",
                displayName: "Sonnet",
                routeability: { status: "supported" }
            }
        ]);
        const preservedDiscovery = ROUTING_POLICY.discoveredModels();
        // Provider Runtime overrides, spread across more than one provider and
        // role so the cleared counts cannot be mistaken for a single-entry case.
        ROUTING_POLICY.setProviderAssignment("claude", "subagent", {
            priority: 2,
            model: "sonnet"
        });
        ROUTING_POLICY.setProviderAssignment("claude", "orchestrator", {
            priority: 1,
            model: "claude-opus-5-5"
        });
        ROUTING_POLICY.setProviderAssignment("antigravity-gemini", "subagent", {
            priority: 1,
            model: "gemini-3.8-flash-high"
        });
        ROUTING_POLICY.setProviderEnabled("claude", false);
        ROUTING_POLICY.setModelEnabled("claude", "sonnet", false);
        ROUTING_POLICY.setProviderLimits("antigravity-gemini", {
            perSession: 2,
            acrossSessions: 5
        });
        ROUTING_POLICY.setAgentModel("claude", "explorer", "sonnet");
        ROUTING_POLICY.setModelApiHost("lattice", "mcode");

        // Out-of-scope state the reset must never touch.
        ROUTING_POLICY.setAgentEnabled("worker", false);
        const preservedAgentEnabled = ROUTING_POLICY.isAgentEnabled("worker");
        const preservedGeneration = ROUTING_POLICY.agentEnablementGeneration("worker");
        manager.setMaxConcurrentThreadsPerSession(6);
        const preservedConcurrency = manager.effectivePerSessionLimit();

        const expectedCounts = {
            roleAssignments: 3,
            disabledProviders: 1,
            disabledModels: 1,
            providerLimits: 1,
            agentModels: 1,
            providerHosts: 1
        };

        const captured = await captureAudit(() =>
            callIncurMutationOperation(PROVIDERS_RESET_OPERATION_PATH, "POST", {
                actor: "operator-a",
                body: { confirm: true }
            })
        );
        assert.equal(captured.result.response.statusCode, 200);
        assert.equal(captured.result.body.schema, "autodev-control-providers-reset-v1");
        assert.equal(captured.result.body.actor, "operator-a");
        assert.deepEqual(captured.result.body.cleared, expectedCounts);
        assert.equal(captured.result.body.reconciliation.status.convergence, "converged");

        // The four provider Runtime override fields are cleared.
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "subagent"), undefined);
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "orchestrator"), undefined);
        assert.equal(ROUTING_POLICY.assignmentFor("antigravity-gemini", "subagent"), undefined);
        assert.equal(ROUTING_POLICY.isProviderDisabled("claude"), false);
        assert.equal(ROUTING_POLICY.isModelEnabled("claude", "sonnet"), true);
        assert.equal(ROUTING_POLICY.limitsFor("antigravity-gemini"), undefined);
        assert.equal(ROUTING_POLICY.agentModelFor("claude", "explorer"), undefined);
        assert.equal(ROUTING_POLICY.chosenModelApiHost("lattice"), null);

        // Static provider registry remains untouched; Reset clears only
        // the in-memory operator overlay and never edits its configuration object.
        assert.equal(ROUTING_POLICY.config, staticRoutingConfig);
        assert.deepEqual(ROUTING_POLICY.config.providers, staticProviders);

        // Everything out of scope survives exactly.
        assert.equal(ROUTING_POLICY.isAgentEnabled("worker"), preservedAgentEnabled);
        assert.equal(ROUTING_POLICY.agentEnablementGeneration("worker"), preservedGeneration);
        assert.deepEqual(ROUTING_POLICY.discoveredModels(), preservedDiscovery);
        assert.equal(manager.effectivePerSessionLimit(), preservedConcurrency);

        const audit = captured.lines
            .map((line) => JSON.parse(line))
            .find((entry) => entry.schema === "autodev-control-api-audit-v1" && entry.action === "reset_providers");
        assert.equal(audit.outcome, "ok");
        assert.equal(audit.resource, PROVIDERS_RESET_OPERATION_PATH);
        assert.deepEqual(audit.changes, { cleared: expectedCounts });

        // The next reset observes the first operation's history for this resource;
        // the first response is empty only because no reset has happened yet.
        const repeated = await callIncurMutationOperation(PROVIDERS_RESET_OPERATION_PATH, "POST", {
            actor: "operator-a",
            body: { confirm: true }
        });
        assert.equal(repeated.response.statusCode, 200);
        assert.deepEqual(repeated.body.cleared, {
            roleAssignments: 0,
            disabledProviders: 0,
            disabledModels: 0,
            providerLimits: 0,
            agentModels: 0,
            providerHosts: 0
        });
        assert.ok(repeated.body.reconciliation.history.some((entry: { action: string }) => entry.action === "reset_providers"));
    } finally {
        ROUTING_POLICY.restoreRuntimeState(priorState);
        for (const provider of ROUTING_POLICY.providerIds()) {
            ROUTING_POLICY.setDiscoveredProviderModels(
                provider,
                priorDiscoveredModels.filter((model) => model.provider === provider).map(({ provider: _provider, ...model }) => model)
            );
        }
        manager.restorePersistence(priorConcurrencyState);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("a failed provider reset persist restores the exact prior provider state", async () => {
    const saved = saveEnvironment();
    const priorState = ROUTING_POLICY.runtimeState();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            throw new Error("disk failure");
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        ROUTING_POLICY.setProviderAssignment("claude", "subagent", {
            priority: 2,
            model: "sonnet"
        });
        ROUTING_POLICY.setProviderEnabled("claude", false);
        ROUTING_POLICY.setModelEnabled("claude", "sonnet", false);
        ROUTING_POLICY.setProviderLimits("claude", {
            perSession: 1,
            acrossSessions: 2
        });
        const stateBeforeReset = ROUTING_POLICY.runtimeState();

        const result = await callIncurMutationOperation(PROVIDERS_RESET_OPERATION_PATH, "POST", {
            actor: "operator-a",
            body: { confirm: true }
        });
        assert.equal(result.response.statusCode, 500);
        assert.equal(result.body.error.code, "autodev_control_api_persistence_failed");
        // A rejected reset must restore the exact state it started from, not an
        // empty one: the in-memory clear happens before persistence is attempted,
        // so the rollback has to put every override back.
        assert.deepEqual(ROUTING_POLICY.runtimeState(), stateBeforeReset);
    } finally {
        ROUTING_POLICY.restoreRuntimeState(priorState);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("provider reset serializes with a concurrent provider role mutation on the shared router-state queue", async () => {
    const saved = saveEnvironment();
    const priorState = ROUTING_POLICY.runtimeState();
    const { promise: firstPersist, resolve: releaseFirstPersist } = Promise.withResolvers<boolean>();
    const { promise: firstPersistStarted, resolve: signalFirstPersist } = Promise.withResolvers<void>();
    let persistCalls = 0;
    let resetCall: Promise<any> | null = null;
    let roleCall: Promise<any> | null = null;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            if (persistCalls === 1) {
                signalFirstPersist();
                return firstPersist;
            }
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        ROUTING_POLICY.setProviderAssignment("claude", "subagent", {
            priority: 2,
            model: "sonnet"
        });

        resetCall = callIncurMutationOperation(PROVIDERS_RESET_OPERATION_PATH, "POST", {
            actor: "operator-a",
            body: { confirm: true }
        });
        await firstPersistStarted;

        // The reset's persist is in flight; a provider role mutation that shares
        // the same router-state queue must wait rather than interleave with the
        // reset's own apply/persist/rollback sequence.
        roleCall = callProviderRoleOperation("antigravity-gemini", "subagent", {
            actor: "operator-a",
            body: { priority: "disabled", model: null }
        });
        const nextTurn = Promise.withResolvers<void>();
        setImmediate(nextTurn.resolve);
        await nextTurn.promise;
        assert.equal(persistCalls, 1, "the role mutation must not persist before the reset's turn completes");

        releaseFirstPersist(true);
        const [resetResult, roleResult] = await Promise.all([resetCall, roleCall]);
        assert.equal(resetResult.response.statusCode, 200);
        assert.equal(roleResult.response.statusCode, 200);
        assert.equal(persistCalls, 2);
        // The role mutation ran strictly after the reset committed, so its
        // assignment must be the one still standing.
        assert.equal(ROUTING_POLICY.assignmentFor("antigravity-gemini", "subagent")?.priority, "disabled");
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "subagent"), undefined);
    } finally {
        releaseFirstPersist(true);
        await Promise.all([resetCall, roleCall].filter(Boolean));
        ROUTING_POLICY.restoreRuntimeState(priorState);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("providers v2 reports routes, credential presence, tier models, priorities, and router health only when observed", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        const body = readControlApiProvidersView();
        assert.equal(body.orchestratorTier, "orchestrator");
        assert.deepEqual(body.tiers.map(({ tier }: { tier: string }) => tier).sort(STRING_COLLATOR.compare), ["orchestrator", "subagent"]);
        const claude = body.providers.find((provider: { id: string }) => provider.id === "claude");
        assert.ok(claude?.route);
        const claudeRoute = claude.route;
        assert.equal(claudeRoute.baseUrl, "acp://claude-agent-acp");
        assert.equal(claudeRoute.healthUrl, null);
        assert.equal(claude.credential.envKey, null);
        assert.equal(claude.credential.configured, true);
        assert.equal(JSON.stringify(body).includes(SERVICE_TOKEN), false);
        assert.deepEqual(claude.models, []);
        for (const { tier, group } of claude.priorities) {
            const groups = ROUTING_POLICY.effectiveScopeGroups()[tier as "orchestrator" | "subagent"];
            assert.ok(groups[group - 1]!.includes("claude"));
        }
        const roleObservation = claude.roles.orchestrator.convergence;
        assert.equal(typeof roleObservation.lastObservationAt, "string");
        assert.deepEqual(claude.roles.orchestrator, {
            priority: ROUTING_POLICY.isProviderEnabledForRole("claude", "orchestrator") ? "auto" : ("disabled" as const),
            model: null,
            reasoningEffort: null,
            effectiveReasoningEffort: null,
            reasoningEffortInForce: true,
            mutable: true,
            // The capability is a fact about the provider, separate from the
            // operator's switch: Claude can create child agents, so it can serve the
            // orchestrator whatever the switch says.
            canServe: true,
            cannotServeReason: null,
            // The router serves this role's admission live, so the read observes it
            // now; with no Control API write there is no apply to date.
            convergence: {
                convergence: "converged",
                desiredGeneration: `orchestrator:enabled=${ROUTING_POLICY.isProviderEnabledForRole("claude", "orchestrator")}`,
                observedGeneration: `orchestrator:enabled=${ROUTING_POLICY.isProviderEnabledForRole("claude", "orchestrator")}`,
                lastApplyAt: null,
                lastObservationAt: roleObservation.lastObservationAt,
                lastError: null,
                explanation: roleObservation.explanation
            }
        });
        assert.equal(roleObservation.explanation.includes("not yet reported"), false);
        assert.equal(claude.health, null, "no router evidence means unobserved");

        setControlApiProviderHealthSource(() => ({
            claude: {
                cooldown: null,
                failureStreak: 0,
                probeFailureStreak: 0,
                lastCheck: null,
                inFlightRequests: 2,
                attempts: 5,
                successes: 5,
                failures: 0,
                lastSuccessAt: "2026-10-05T15:00:00.000Z",
                lastFailure: null
            }
        }));
        const observed = readControlApiProvidersView();
        const observedClaude = observed.providers.find((provider: { id: string }) => provider.id === "claude");
        assert.ok(observedClaude?.health);
        assert.equal(observedClaude.health.inFlightRequests, 2);
        const observedCodex = observed.providers.find((provider: { id: string }) => provider.id === "codex");
        assert.ok(observedCodex);
        assert.equal(observedCodex.health, null);
    } finally {
        setControlApiProviderHealthSource(null);
        restoreEnvironment(saved);
    }
});

test("models v2 lists each discovered provider and model pair with display names and enablement", async () => {
    const saved = saveEnvironment();
    const codexCatalog = JSON.parse(readFileSync(new URL("../../config/catalogs/codex-model-catalog.json", import.meta.url), "utf8")) as {
        models: Array<{ slug: string; display_name: string }>;
    };
    const codexSample = codexCatalog.models[0]!;
    try {
        configure();
        setControlApiProviderModelDiscoverySource(() => ({
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                {
                    provider: "claude",
                    discovery: {
                        status: "observed",
                        source: "fixture",
                        observedAt: "2026-10-14T12:00:00.000Z",
                        lastAttemptAt: "2026-10-14T12:00:00.000Z",
                        models: [{ id: "sonnet", displayName: null, routeability: { status: "supported" } }]
                    }
                },
                {
                    provider: "codex",
                    discovery: {
                        status: "observed",
                        source: "fixture",
                        observedAt: "2026-10-14T12:00:00.000Z",
                        lastAttemptAt: "2026-10-14T12:00:00.000Z",
                        models: [{ id: codexSample.slug, displayName: null, routeability: { status: "supported" } }]
                    }
                }
            ]
        }));
        ROUTING_POLICY.setDiscoveredProviderModels("claude", [{ id: "sonnet", displayName: null, routeability: { status: "supported" } }]);
        ROUTING_POLICY.setDiscoveredProviderModels("codex", [{ id: codexSample.slug, displayName: null, routeability: { status: "supported" } }]);

        const result = readControlApiModelCatalog();
        assert.equal(result.schema, "autodev-control-models-v2");
        assert.equal(result.source, "providers.jsonc");
        const keys = result.models.map((model) => `${model.provider}/${model.id}`);
        assert.equal(new Set(keys).size, keys.length);
        assert.ok(keys.includes("claude/sonnet"));
        assert.ok(keys.includes(`codex/${codexSample.slug}`));
        const sonnet = result.models.find((model) => model.id === "sonnet");
        assert.equal(sonnet?.displayName, "Claude Sonnet subscription");
        const codexModel = result.models.find((model) => model.id === codexSample.slug);
        assert.equal(codexModel?.provider, "codex");
        assert.equal(codexModel?.displayName, codexSample.display_name);
    } finally {
        setControlApiProviderModelDiscoverySource(null);
        ROUTING_POLICY.setDiscoveredProviderModels("claude", [], { status: "unavailable" });
        ROUTING_POLICY.setDiscoveredProviderModels("codex", [], { status: "unavailable" });
        restoreEnvironment(saved);
    }
});

test("the model catalog read resolves the repository root when it reads, not when it loads", (t) => {
    const saved = saveEnvironment();
    const previousRepositoryRoot = process.env.AUTODEV_REPO_ROOT;
    const root = temporaryDirectory(t, "autodev-control-catalog-root-");
    const codexCatalog = JSON.parse(readFileSync(new URL("../../config/catalogs/codex-model-catalog.json", import.meta.url), "utf8")) as {
        models: Array<{ slug: string; display_name: string }>;
    };
    const codexSample = codexCatalog.models[0]!;
    try {
        configure();
        const catalogDirectory = join(root, "config", "catalogs");
        mkdirSync(catalogDirectory, { recursive: true });
        writeFileSync(
            join(catalogDirectory, "codex-model-catalog.json"),
            JSON.stringify({
                models: [
                    { slug: codexSample.slug, display_name: "Catalogued Codex Model", default_reasoning_level: null, supported_reasoning_levels: [] }
                ]
            })
        );
        setControlApiProviderModelDiscoverySource(() => ({
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                {
                    provider: "codex",
                    discovery: {
                        status: "observed",
                        source: "fixture",
                        observedAt: "2026-10-14T12:00:00.000Z",
                        lastAttemptAt: "2026-10-14T12:00:00.000Z",
                        models: [{ id: codexSample.slug, displayName: null, routeability: { status: "supported" } }]
                    }
                }
            ]
        }));
        ROUTING_POLICY.setDiscoveredProviderModels("codex", [{ id: codexSample.slug, displayName: null, routeability: { status: "supported" } }]);
        // The root is named after this module was imported, so a root the read
        // resolved at load time would miss it.
        process.env.AUTODEV_REPO_ROOT = root;
        const result = readControlApiModelCatalog();
        const codexModel = result.models.find((model) => model.id === codexSample.slug);
        assert.equal(codexModel?.displayName, "Catalogued Codex Model");
    } finally {
        setControlApiProviderModelDiscoverySource(null);
        ROUTING_POLICY.setDiscoveredProviderModels("codex", [], { status: "unavailable" });
        if (previousRepositoryRoot === undefined) delete process.env.AUTODEV_REPO_ROOT;
        else process.env.AUTODEV_REPO_ROOT = previousRepositoryRoot;
        restoreEnvironment(saved);
    }
});

test("model enablement becomes mutable only for an observed routeable provider model", async () => {
    const saved = saveEnvironment();
    const entry = { provider: "claude", model: "sonnet" };
    const previousDiscovered = ROUTING_POLICY.discoveredModels()
        .filter((model) => model.provider === entry.provider)
        .map(({ id, displayName, routeability }) => ({
            id,
            displayName,
            routeability
        }));
    try {
        configure();
        setControlApiProviderModelDiscoverySource(() => ({
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                {
                    provider: entry.provider,
                    discovery: {
                        status: "observed",
                        source: "fixture provider listing",
                        observedAt: "2026-10-14T12:00:00.000Z",
                        lastAttemptAt: "2026-10-14T12:00:00.000Z",
                        models: [
                            {
                                id: entry.model,
                                displayName: null,
                                routeability: { status: "supported" }
                            }
                        ]
                    }
                }
            ]
        }));
        ROUTING_POLICY.setDiscoveredProviderModels(entry.provider, [
            {
                id: entry.model,
                displayName: null,
                routeability: { status: "supported" }
            }
        ]);

        const result = readControlApiModelCatalog();
        const discovered = result.models.find((model) => model.id === entry.model);
        assert.equal(discovered?.enablement.mutable, true);
    } finally {
        setControlApiProviderModelDiscoverySource(null);
        ROUTING_POLICY.setDiscoveredProviderModels(entry.provider, previousDiscovered);
        restoreEnvironment(saved);
    }
});

test("operator model PATCH validates, persists, audits, and rolls back on persistence failure", async () => {
    const saved = saveEnvironment();
    const { model, provider } = { provider: "claude", model: "sonnet" };
    const path = MODEL_ENABLEMENT_OPERATION_PATH;
    const previousDiscovered = ROUTING_POLICY.discoveredModels()
        .filter((entry) => entry.provider === provider)
        .map(({ id, displayName, routeability }) => ({
            id,
            displayName,
            routeability
        }));
    let persistCalls = 0;
    let isFailPersist = false;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            if (isFailPersist) throw new Error("disk failure");
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        setControlApiProviderModelDiscoverySource(() => ({
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                {
                    provider,
                    discovery: {
                        status: "observed",
                        source: "fixture provider listing",
                        observedAt: "2026-10-14T12:00:00.000Z",
                        lastAttemptAt: "2026-10-14T12:00:00.000Z",
                        models: [
                            {
                                id: model,
                                displayName: null,
                                routeability: { status: "supported" }
                            }
                        ]
                    }
                }
            ]
        }));
        ROUTING_POLICY.setDiscoveredProviderModels(provider, [{ id: model, displayName: null, routeability: { status: "supported" } }]);
        const viewer = await callIncurMutationOperation(path, "PATCH", {
            actor: "viewer-a",
            body: { provider, model, enabled: false }
        });
        assert.equal(viewer.response.statusCode, 403);

        const extraField = await callIncurMutationOperation(path, "PATCH", {
            actor: "operator-a",
            body: { provider, model, enabled: false, tier: "default" }
        });
        assert.equal(extraField.response.statusCode, 400);

        const unknown = await callIncurMutationOperation(MODEL_ENABLEMENT_OPERATION_PATH, "PATCH", {
            actor: "operator-a",
            body: { provider, model: "gpt-not-configured", enabled: false }
        });
        assert.equal(unknown.response.statusCode, 404);
        assert.equal(unknown.body.error.code, "autodev_control_api_unknown_model");

        const read = await call("GET", path, { actor: "operator-a" });
        assert.equal(read.response.statusCode, 405);
        assert.equal(read.response.headers.allow, "PATCH");
        assert.equal(persistCalls, 0);

        resetTelemetryExporter();
        const captured = await captureAudit(() =>
            callIncurMutationOperation(path, "PATCH", { actor: "operator-a", body: { provider, model, enabled: false } })
        );
        assert.equal(captured.result.response.statusCode, 200);
        assert.equal(captured.result.body.schema, "autodev-control-model-v2");
        assert.equal(captured.result.body.provider, provider);
        assert.equal(captured.result.body.model, model);
        assert.equal(captured.result.body.enabled, false);
        assert.equal(captured.result.body.previous, true);
        assert.equal(captured.result.body.actor, "operator-a");
        // A model apply publishes the same desired-vs-actual evidence a provider
        // role does, so "did my toggle land?" is answerable for every mutable
        // routing resource rather than only for the provider ones.
        assert.equal(captured.result.body.reconciliation.status.convergence, "converged");
        assert.equal(captured.result.body.reconciliation.status.desiredGeneration, "enabled=false");
        assert.equal(captured.result.body.reconciliation.status.observedGeneration, "enabled=false");
        assert.equal(captured.result.body.reconciliation.status.lastError, null);
        assert.ok(captured.result.body.reconciliation.history.some((entry: { action: string }) => entry.action === "patch_model"));
        assert.equal(ROUTING_POLICY.isModelEnabled(provider, model), false);
        assert.deepEqual(ROUTING_POLICY.runtimeState().disabledModels, [`${provider}/${model}`]);
        assert.equal(persistCalls, 1);
        const audit = captured.lines.map((line) => JSON.parse(line)).find((entry) => entry.schema === "autodev-control-api-audit-v1");
        assert.equal(audit.action, "patch_model");
        assert.equal(audit.resource, modelResource(provider, model));
        assert.deepEqual(audit.changes, { enabled: false, previous: true });
        assert.equal(audit.desiredGeneration, "enabled=false");
        assert.equal(audit.observedGeneration, audit.desiredGeneration);
        assert.equal(audit.restartRequired, false);
        assert.equal(
            getFinishedSpans().find((span) => span.name === "autodev.control.mutation" && span.attributes["autodev.control.action"] === "patch_model")
                ?.attributes["autodev.control.outcome"],
            "ok"
        );

        isFailPersist = true;
        const failed = await callIncurMutationOperation(path, "PATCH", {
            actor: "operator-a",
            body: { provider, model, enabled: true }
        });
        assert.equal(failed.response.statusCode, 500);
        assert.equal(ROUTING_POLICY.isModelEnabled(provider, model), false, "a failed persist rolls the model back to its previous state");
    } finally {
        resetTelemetryExporter();
        ROUTING_POLICY.resetDisabledModels();
        setControlApiProviderModelDiscoverySource(null);
        ROUTING_POLICY.setDiscoveredProviderModels(provider, previousDiscovered);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("Copilot declared models support assignment and independent enablement for shared IDs", async () => {
    const saved = saveEnvironment();
    const savedPolicy = ROUTING_POLICY.runtimeState();
    const priorDiscovery = ROUTING_POLICY.discoveredModels();
    const service = new ProviderModelDiscoveryService({
        providerIds: () => ["copilot"],
        adapters: {}
    });
    const providers = ["codex", "copilot"];
    const model = "gpt-5.3-codex";
    const codexModels = [model, "gpt-codex-only-fixture"].map((id) => ({
        id,
        displayName: "Codex fixture model",
        routeability: { status: "supported" as const }
    }));
    let isCodexStale = false;
    let isFailPersist = false;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            if (isFailPersist) {
                ROUTING_POLICY.setDiscoveredProviderModels("copilot", []);
                throw new Error("disk failure after discovery changed");
            }
            return true;
        }
    } as unknown as RouterPersistence);
    const path = MODEL_ENABLEMENT_OPERATION_PATH;
    try {
        configure();
        ROUTING_POLICY.setDiscoveredProviderModels("codex", codexModels);
        setControlApiProviderModelDiscoverySource(() => {
            const snapshot = service.snapshot();
            const evidence = {
                source: "fixture Codex listing",
                observedAt: "2026-10-14T12:00:00.000Z",
                lastAttemptAt: "2026-10-14T12:00:00.000Z",
                models: codexModels
            };
            return {
                ...snapshot,
                providers: [
                    ...snapshot.providers,
                    {
                        provider: "codex",
                        discovery: isCodexStale ? { ...evidence, status: "stale", reason: "Listing failed." } : { ...evidence, status: "observed" }
                    }
                ]
            };
        });
        const catalog = await readControlApiProviderCatalogSnapshot();
        const { providers: reported } = controlApiProviderModelsResponseSchema.parse(catalog.models);
        assert.equal(reported[0]?.discovery.status, "declared");

        const unlisted = await callProviderRoleOperation("copilot", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model: "gpt-codex-only-fixture" }
        });
        assert.equal(unlisted.response.statusCode, 400);
        const assigned = await callProviderRoleOperation("copilot", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model }
        });
        assert.equal(assigned.response.statusCode, 200);
        assert.equal(assigned.body.model, model);
        assert.equal(ROUTING_POLICY.roleCandidates("worker").find(({ provider }) => provider === "copilot")?.model, model);
        const capturedAgent = await captureAudit(() => callProviderRoutingOperation("copilot", { scope: "subagent", agentRole: "worker", model }));
        const agent = capturedAgent.result;
        assert.equal(agent.response.statusCode, 200);
        assert.equal(agent.body.schema, "autodev-control-provider-agent-model-v1");
        assert.equal(agent.body.role, "worker");
        assert.equal(agent.body.model, model);
        const agentAudit = capturedAgent.lines.map((line) => JSON.parse(line)).find((entry) => entry.schema === "autodev-control-api-audit-v1");
        assert.equal(agentAudit?.action, "patch_provider_agent_model");

        const changed = await callIncurMutationOperation(path, "PATCH", {
            actor: "operator-a",
            body: { provider: "copilot", model, enabled: false }
        });
        assert.equal(changed.response.statusCode, 200);
        assert.equal(changed.body.provider, "copilot");
        assert.deepEqual(ROUTING_POLICY.runtimeState().disabledModels, [`copilot/${model}`]);

        isCodexStale = true;
        const result = readControlApiModelCatalog();
        const { models } = controlApiModelsResponseSchema.parse(result);
        const rows = models.filter((row) => row.id === model);
        assert.deepEqual(
            rows.map((row) => [
                row.provider,
                row.displayName,
                row.enablement.enabled,
                row.enablement.mutable,
                row.enablement.convergence.convergence
            ]),
            [
                ["codex", "Codex fixture model", true, false, "not-observed"],
                ["copilot", null, false, true, "converged"]
            ]
        );
        const stale = await callIncurMutationOperation(MODEL_ENABLEMENT_OPERATION_PATH, "PATCH", {
            actor: "operator-a",
            body: { provider: "codex", model, enabled: false }
        });
        assert.equal(stale.response.statusCode, 409);
        assert.equal(
            ROUTING_POLICY.roleCandidates("worker").some(({ provider }) => provider === "copilot"),
            false
        );
        isFailPersist = true;
        const failed = await callIncurMutationOperation(path, "PATCH", {
            actor: "operator-a",
            body: { provider: "copilot", model, enabled: true }
        });
        assert.equal(failed.response.statusCode, 500);
        assert.deepEqual(ROUTING_POLICY.runtimeState().disabledModels, [`copilot/${model}`]);
    } finally {
        setDefaultPersistenceManager(originalPersistence);
        setControlApiProviderModelDiscoverySource(null);
        service.stop();
        for (const provider of providers) {
            ROUTING_POLICY.setDiscoveredProviderModels(
                provider,
                priorDiscovery.filter((entry) => entry.provider === provider)
            );
        }
        ROUTING_POLICY.restoreRuntimeState(savedPolicy);
        restoreEnvironment(saved);
    }
});

test("operator cannot change model enablement without current routeable availability", async () => {
    const saved = saveEnvironment();
    const configured = { provider: "claude", model: "sonnet" };
    const previousDiscovered = ROUTING_POLICY.discoveredModels()
        .filter((entry) => entry.provider === configured.provider)
        .map(({ id, displayName, routeability }) => ({
            id,
            displayName,
            routeability
        }));
    let persistCalls = 0;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        setControlApiProviderModelDiscoverySource(() => ({
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                {
                    provider: configured.provider,
                    discovery: {
                        status: "unavailable",
                        source: "fixture provider listing",
                        lastAttemptAt: "2026-10-14T12:00:00.000Z",
                        reason: "Provider model listing is unavailable."
                    }
                }
            ]
        }));
        ROUTING_POLICY.setDiscoveredProviderModels(configured.provider, []);

        const result = await callIncurMutationOperation(MODEL_ENABLEMENT_OPERATION_PATH, "PATCH", {
            actor: "operator-a",
            body: { provider: configured.provider, model: configured.model, enabled: false }
        });
        assert.equal(result.response.statusCode, 409);
        assert.equal(result.body.error.code, "autodev_control_api_model_not_currently_routeable");
        assert.equal(ROUTING_POLICY.isModelEnabled(configured.provider, configured.model), true);
        assert.equal(persistCalls, 0);
    } finally {
        setControlApiProviderModelDiscoverySource(null);
        ROUTING_POLICY.setDiscoveredProviderModels(configured.provider, previousDiscovered);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("provider role edits preserve an unavailable current model but accept new models only from current routeable discovery", async () => {
    const saved = saveEnvironment();
    const provider = "claude";
    const role = "subagent" as const;
    const previousAssignment = ROUTING_POLICY.assignmentFor(provider, role);
    const previousDiscovered = ROUTING_POLICY.discoveredModels()
        .filter((entry) => entry.provider === provider)
        .map(({ id, displayName, routeability }) => ({
            id,
            displayName,
            routeability
        }));
    const discoveredModel = {
        id: "claude-opus-6-0",
        displayName: null,
        routeability: { status: "supported" as const }
    };
    let persistCalls = 0;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            return true;
        }
    } as unknown as RouterPersistence);
    const publishDiscovery = (discovery: ControlApiProviderModelDiscovery) =>
        setControlApiProviderModelDiscoverySource(() => ({
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [{ provider, discovery }]
        }));
    try {
        configure();
        ROUTING_POLICY.setProviderAssignment(provider, role, {
            priority: 1,
            model: "sonnet"
        });
        publishDiscovery({
            status: "stale",
            source: "fixture provider listing",
            observedAt: "2026-10-14T11:00:00.000Z",
            lastAttemptAt: "2026-10-14T12:00:00.000Z",
            reason: "Provider model listing timed out.",
            models: [discoveredModel]
        });
        ROUTING_POLICY.setDiscoveredProviderModels(provider, [discoveredModel]);

        const preserved = await callProviderRoleOperation(provider, role, {
            actor: "operator-a",
            body: { priority: 2, model: "sonnet" }
        });
        assert.equal(preserved.response.statusCode, 200);
        assert.equal(preserved.body.model, "sonnet");
        assert.equal(ROUTING_POLICY.assignmentFor(provider, role)?.priority, 2);

        const staleChoice = await callProviderRoleOperation(provider, role, {
            actor: "operator-a",
            body: { priority: 3, model: discoveredModel.id }
        });
        assert.equal(staleChoice.response.statusCode, 400);

        publishDiscovery({
            status: "observed",
            source: "fixture provider listing",
            observedAt: "2026-10-14T12:01:00.000Z",
            lastAttemptAt: "2026-10-14T12:01:00.000Z",
            models: [discoveredModel]
        });
        const availableChoice = await callProviderRoleOperation(provider, role, {
            actor: "operator-a",
            body: { priority: 3, model: discoveredModel.id }
        });
        assert.equal(availableChoice.response.statusCode, 200);
        assert.equal(availableChoice.body.model, discoveredModel.id);

        publishDiscovery({
            status: "unavailable",
            source: "fixture provider listing",
            lastAttemptAt: "2026-10-14T12:02:00.000Z",
            reason: "Provider model listing is unavailable."
        });
        ROUTING_POLICY.setDiscoveredProviderModels(provider, []);
        const preserveDuringOutage = await callProviderRoleOperation(provider, role, {
            actor: "operator-a",
            body: { priority: 1, model: discoveredModel.id }
        });
        assert.equal(preserveDuringOutage.response.statusCode, 200);
        assert.equal(preserveDuringOutage.body.model, discoveredModel.id);

        const newUnobservedChoice = await callProviderRoleOperation(provider, role, {
            actor: "operator-a",
            body: { priority: 2, model: "claude-opus-6-1" }
        });
        assert.equal(newUnobservedChoice.response.statusCode, 400);
        assert.ok(persistCalls >= 3);
    } finally {
        setControlApiProviderModelDiscoverySource(null);
        ROUTING_POLICY.setDiscoveredProviderModels(provider, previousDiscovered);
        if (previousAssignment) ROUTING_POLICY.setProviderAssignment(provider, role, previousAssignment);
        else ROUTING_POLICY.clearProviderAssignment(provider, role);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("read-only canonical operations reject unsupported methods", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        const toolsReadOnly = await call("PATCH", TOOLS_CATALOG_OPERATION_PATH, {
            actor: "operator-a",
            body: {}
        });
        assert.equal(toolsReadOnly.response.statusCode, 405);
    } finally {
        restoreEnvironment(saved);
    }
});

test("Tools catalog stays authoritative when the role projection is empty but the RuleSync MCP source is valid", async () => {
    const saved = saveEnvironment();
    const priorContract = getDefaultExecutionContract();
    try {
        configure();
        setExecutionContractForTests({
            roles: {},
            providers: {}
        } as ExecutionContract);
        const tools = await callToolsCatalog({
            actor: "viewer-a"
        });
        assert.equal(tools.response.statusCode, 200);
        assert.equal(tools.body.schema, "autodev-control-tools-v2");
        // The composite read model still reports declared MCP/plugin tools
        // because the canonical RuleSync source is authoritative on its own.
        assert.equal(tools.body.coverage, "complete");
        assert.equal(tools.body.validity, "valid");
        // The contract was handed to the Runtime, so it was observed: the empty
        // role projection above is a measurement, not a missing read.
        assert.equal(tools.body.executionContractObserved, true);
        assert.equal(typeof tools.body.totalTools, "number");
        assert.ok(Array.isArray(tools.body.tools));
        assert.ok(
            tools.body.tools.every((tool: { exposedRoles: readonly string[] }) => Array.isArray(tool.exposedRoles) && tool.exposedRoles.length === 0)
        );
        assert.equal(tools.body.usageLink, "/usage");
        assert.equal(tools.body.readOnly, true);
    } finally {
        setExecutionContractForTests(priorContract);
        restoreEnvironment(saved);
    }
});

test("Tools catalog reads the RuleSync MCP source from the request's repository root", async () => {
    const saved = saveEnvironment();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-tools-root-"));
    try {
        configure();
        // The installed Runtime lives outside the repository, so a catalogue read
        // relative to the module's own location finds no RuleSync source and
        // reports the whole catalogue as not observed.
        const absent = await callToolsCatalog({ actor: "viewer-a", repositoryRoot });
        assert.equal(absent.response.statusCode, 200);
        assert.equal(absent.body.validity, "not-observed");

        mkdirSync(join(repositoryRoot, ".rulesync"), { recursive: true });
        cpSync(join(process.cwd(), ".rulesync", "mcp.jsonc"), join(repositoryRoot, ".rulesync", "mcp.jsonc"));
        const present = await callToolsCatalog({ actor: "viewer-a", repositoryRoot });
        assert.equal(present.response.statusCode, 200);
        assert.equal(present.body.validity, "valid");
        assert.ok(present.body.tools.length > 0);
    } finally {
        rmSync(repositoryRoot, { recursive: true, force: true });
        restoreEnvironment(saved);
    }
});

test("the tool catalogue's count is not observed when the execution contract was not read", async (t) => {
    const saved = saveEnvironment();
    const priorContract = getDefaultExecutionContract();
    const priorContractFile = process.env.CODEX_EXECUTION_CONTRACT_FILE;
    try {
        configure();
        // A contract path that exists but cannot be read: the accessor finds it,
        // fails to read it, and falls back to an empty contract. The roles it
        // would have contributed are then missing from the catalogue, so a count
        // over the catalogue is a count over a scope that was only partly read.
        const unreadable = temporaryDirectory(t, "autodev-contract-");
        process.env.CODEX_EXECUTION_CONTRACT_FILE = unreadable;
        setExecutionContractForTests(null);
        const tools = await callToolsCatalog({
            actor: "viewer-a"
        });
        assert.equal(tools.response.statusCode, 200);
        // The RuleSync catalogue was read, so the contract's is the one read that
        // failed -- and one unread read makes the count incomplete rather than
        // small. The count used to be a number, and it was exactly right for the
        // tools that arrived and merely incomplete for the ones the contract
        // would have contributed.
        assert.equal(tools.body.validity, "valid");
        assert.equal(tools.body.totalTools, null);
        // The read that failed is named, so the Console can say which half of the
        // catalogue it has. The accessor fell back to an empty contract, and an
        // empty contract and a contract nobody read look the same to every caller
        // that only sees the roles.
        assert.equal(tools.body.executionContractObserved, false);
        // The agents catalogue is the contract's roles, so the same read decides
        // whether its count is a count. It used to be `agents.length` -- a number
        // that said the contract declares no role, for a contract nobody read.
        const agents = await call("GET", AGENTS_OPERATION_PATH, {
            actor: "viewer-a"
        });
        assert.equal(agents.response.statusCode, 200);
        assert.equal(agents.body.data.executionContractObserved, false);
        assert.equal(agents.body.data.totalAgents, null);
    } finally {
        if (priorContractFile === undefined) {
            delete process.env.CODEX_EXECUTION_CONTRACT_FILE;
        } else {
            process.env.CODEX_EXECUTION_CONTRACT_FILE = priorContractFile;
        }
        setExecutionContractForTests(priorContract);
        restoreEnvironment(saved);
    }
});

test("a prompt detail whose command could not be read is not an unknown prompt", async () => {
    const saved = saveEnvironment();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-prompt-source-"));
    try {
        configure();
        // A command file that is there and cannot be parsed. The catalogue already
        // says the source is invalid, and the detail used to answer 404 anyway --
        // "this prompt does not exist" -- for a prompt that is present and
        // unreadable.
        const commandsDirectory = join(repositoryRoot, ".rulesync", "commands");
        mkdirSync(commandsDirectory, { recursive: true });
        writeFileSync(join(commandsDirectory, "audit.md"), "No command frontmatter.");
        const detail = await callIncurReadOperation(PROMPT_DETAIL_OPERATION_PATH, { name: "audit" }, { actor: "viewer-a", repositoryRoot });
        assert.equal(detail.response.statusCode, 503);
        assert.equal(detail.body.error.code, "autodev_control_api_prompt_command_source_not_read");
        // The reason names the file and the fault, so an operator can repair it
        // instead of looking for a prompt that was renamed.
        assert.match(detail.body.error.message, /audit/u);
        assert.match(detail.body.error.message, /must have valid YAML frontmatter/u);
    } finally {
        restoreEnvironment(saved);
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("a prompt that is not there is still an unknown prompt", async () => {
    const saved = saveEnvironment();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-prompt-absent-"));
    try {
        configure();
        const commandsDirectory = join(repositoryRoot, ".rulesync", "commands");
        mkdirSync(commandsDirectory, { recursive: true });
        const detail = await callIncurReadOperation(PROMPT_DETAIL_OPERATION_PATH, { name: "absent" }, { actor: "viewer-a", repositoryRoot });
        // A prompt nobody wrote is a 404. The 503 is for a prompt that could not
        // be read, and the two must not be confused.
        assert.equal(detail.response.statusCode, 404);
        assert.equal(detail.body.error.code, "autodev_control_api_unknown_prompt");
    } finally {
        restoreEnvironment(saved);
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("a prompt version whose catalogue could not be read is not an unknown version", async () => {
    const saved = saveEnvironment();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-prompt-version-"));
    try {
        configure();
        // A command file that is there and cannot be parsed. The catalogue that
        // names the commands is broken, so nobody can say whether this command has
        // a committed version at all -- which is not the same as the version not
        // existing.
        const commandsDirectory = join(repositoryRoot, ".rulesync", "commands");
        mkdirSync(commandsDirectory, { recursive: true });
        writeFileSync(join(commandsDirectory, "audit.md"), "No command frontmatter.");
        const version = await callIncurReadOperation(
            PROMPT_VERSION_OPERATION_PATH,
            { name: "audit", versionHash: "a".repeat(40) },
            { actor: "viewer-a", repositoryRoot }
        );
        assert.equal(version.response.statusCode, 503);
        assert.equal(version.body.error.code, "autodev_control_api_prompt_version_source_not_read");
        // The reason names the catalogue's own fault, so the operator repairs the
        // file instead of hunting for a revision that was never committed.
        assert.match(version.body.error.message, /must have valid YAML frontmatter/u);
    } finally {
        restoreEnvironment(saved);
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("a skill whose catalogue could not be read is not an unknown skill", async () => {
    const saved = saveEnvironment();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-skill-catalogue-"));
    try {
        configure();
        // A skill whose SKILL.md cannot be parsed. The catalogue is invalid, and
        // a read that answered 404 would say the skill does not exist when nobody
        // could read the file that would have said whether it does.
        const skillsDirectory = join(repositoryRoot, ".rulesync", "skills", "audit");
        mkdirSync(skillsDirectory, { recursive: true });
        writeFileSync(join(skillsDirectory, "SKILL.md"), "No skill frontmatter.");

        // The collection says the catalogue could not be applied, and says why.
        const catalogue = await callIncurReadOperation(SKILLS_OPERATION_PATH, {}, { actor: "viewer-a", repositoryRoot });
        assert.equal(catalogue.response.statusCode, 200);
        assert.equal(catalogue.body.valid, false);
        assert.ok(catalogue.body.issues.length > 0);
        assert.match(catalogue.body.issues.map((issue: { message: string }) => issue.message).join("\n"), /frontmatter/u);

        // And the skill's own source read names the skill's own fault, rather
        // than reporting that the skill is not there.
        const skill = await callIncurReadOperation(SKILL_CONTENT_OPERATION_PATH, { name: "audit" }, { actor: "viewer-a", repositoryRoot });
        assert.equal(skill.response.statusCode, 409);
        assert.equal(skill.body.error.code, "autodev_control_skill_source_invalid");
        assert.match(skill.body.error.message, /catalog is invalid/u);
    } finally {
        restoreEnvironment(saved);
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("a role assignment naming a declared curated skill resolves without the materialized tree", async () => {
    const saved = saveEnvironment();
    const priorContract = getDefaultExecutionContract();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-skill-curated-"));
    try {
        configure();
        const skillsDirectory = join(repositoryRoot, ".rulesync", "skills", "audit");
        mkdirSync(skillsDirectory, { recursive: true });
        writeFileSync(join(skillsDirectory, "SKILL.md"), "---\nname: audit\ndescription: Audit the source.\n---\n\n# Audit\n");
        // `impeccable` is declared but `.rulesync/skills/.curated/` was never
        // materialized: the declaration alone is what resolves it.
        writeFileSync(join(repositoryRoot, "rulesync.jsonc"), '{ "sources": [{ "source": "pbakaus/impeccable", "skills": ["impeccable"] }] }');
        setExecutionContractForTests({
            roles: { worker: { skills: ["audit", "impeccable", "undeclared"] } },
            providers: {}
        } as unknown as ExecutionContract);

        const catalogue = await callIncurReadOperation(SKILLS_OPERATION_PATH, {}, { actor: "viewer-a", repositoryRoot });
        assert.equal(catalogue.response.statusCode, 200);
        assert.equal(catalogue.body.valid, true);
        // Curated skills are not canonical rows: they have no editable source here.
        assert.deepEqual(
            catalogue.body.skills.map((skill: { name: string }) => skill.name),
            ["audit"]
        );
        assert.deepEqual(catalogue.body.unresolvedAssignments, [{ name: "undeclared", roles: ["worker"] }]);

        // A declaration that cannot enumerate its skills leaves the join unperformed.
        writeFileSync(join(repositoryRoot, "rulesync.jsonc"), '{ "sources": [{ "source": "google/skills" }] }');
        const unenumerable = await callIncurReadOperation(SKILLS_OPERATION_PATH, {}, { actor: "viewer-a", repositoryRoot });
        assert.equal(unenumerable.body.valid, false);
        assert.equal(unenumerable.body.unresolvedAssignments, null);
        assert.deepEqual(
            unenumerable.body.issues.map((issue: { location: string }) => issue.location),
            ["rulesync.jsonc sources[0]"]
        );
    } finally {
        setExecutionContractForTests(priorContract);
        restoreEnvironment(saved);
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("an agent detail whose role prompt could not be read does not publish an empty prompt", async () => {
    const saved = saveEnvironment();
    const priorContract = getDefaultExecutionContract();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-agent-prompt-"));
    try {
        configure();
        setExecutionContractForTests({
            roles: { reviewer: { mcp: [] } },
            providers: {}
        } as unknown as ExecutionContract);
        // The role's prompt is there and is not a regular file, so it cannot be
        // read as a prompt. The detail used to publish an empty string for it,
        // which claimed the prompt was read and held nothing.
        mkdirSync(join(repositoryRoot, ".rulesync", "subagents", "reviewer.md"), {
            recursive: true
        });
        const detail = await callAgentDetail("reviewer", { actor: "viewer-a", repositoryRoot });
        assert.equal(detail.response.statusCode, 200);
        assert.equal(detail.body.systemPrompt, null);
        // The path is still published: the prompt is there, nobody could read it.
        assert.equal(detail.body.promptPath, ".rulesync/subagents/reviewer.md");
        // The canonical revision of a prompt nobody could read is not known, and a
        // digest of nothing is an identity that names no prompt.
        assert.equal(detail.body.reconciliation.status.desiredGeneration, null);
        assert.equal(detail.body.reconciliation.status.convergence, "not-observed");
    } finally {
        setExecutionContractForTests(priorContract);
        restoreEnvironment(saved);
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("a permissions response says whether the execution contract was read", async (t) => {
    const saved = saveEnvironment();
    const priorContract = getDefaultExecutionContract();
    const priorContractFile = process.env.CODEX_EXECUTION_CONTRACT_FILE;
    try {
        configure();
        // A contract path that exists but cannot be read: the accessor falls back
        // to an empty contract, so the role matrices are empty. The response used
        // to publish that empty set with nothing saying why, and the Console read
        // it as a contract that declares no role.
        const unreadable = temporaryDirectory(t, "autodev-permissions-contract-");
        process.env.CODEX_EXECUTION_CONTRACT_FILE = unreadable;
        setExecutionContractForTests(null);
        const permissions = await callIncurReadOperation(
            PERMISSIONS_OPERATION_PATH,
            {},
            {
                actor: "viewer-a"
            }
        );
        assert.equal(permissions.response.statusCode, 200);
        assert.equal(permissions.body.executionContractObserved, false);
        assert.deepEqual(permissions.body.rolePermissions, {});
        // The policy's own read is a separate fact: a policy that was read says
        // nothing about the contract, and the response keeps the two apart.
        assert.equal(typeof permissions.body.policyStatus, "string");
    } finally {
        if (priorContractFile === undefined) {
            delete process.env.CODEX_EXECUTION_CONTRACT_FILE;
        } else {
            process.env.CODEX_EXECUTION_CONTRACT_FILE = priorContractFile;
        }
        setExecutionContractForTests(priorContract);
        restoreEnvironment(saved);
    }
});

test("an agent detail whose contract was not read is not an unknown role", async (t) => {
    const saved = saveEnvironment();
    const priorContract = getDefaultExecutionContract();
    const priorContractFile = process.env.CODEX_EXECUTION_CONTRACT_FILE;
    try {
        configure();
        // A contract path that exists but cannot be read: the accessor falls back
        // to an empty contract, so the roles are not known rather than absent.
        const unreadable = temporaryDirectory(t, "autodev-contract-");
        process.env.CODEX_EXECUTION_CONTRACT_FILE = unreadable;
        setExecutionContractForTests(null);
        const detail = await callAgentDetail("orchestrator", { actor: "viewer-a" });
        // "Unknown agent role" would be a claim the contract never made: it says
        // the role does not exist, when the truth is that nobody read the file
        // that would have said whether it does.
        assert.equal(detail.response.statusCode, 503);
        assert.equal(detail.body.error.code, "autodev_control_api_execution_contract_not_observed");
        assert.match(detail.body.error.message, /execution contract was not read/u);
    } finally {
        if (priorContractFile === undefined) {
            delete process.env.CODEX_EXECUTION_CONTRACT_FILE;
        } else {
            process.env.CODEX_EXECUTION_CONTRACT_FILE = priorContractFile;
        }
        setExecutionContractForTests(priorContract);
        restoreEnvironment(saved);
    }
});

test("Agent enablement is Runtime-owned, revision-bound, and independent of provider assignments", async () => {
    const saved = saveEnvironment();
    const priorContract = getDefaultExecutionContract();
    const previousPolicyState = ROUTING_POLICY.runtimeState();
    const previousAssignment = ROUTING_POLICY.assignmentFor("claude", "subagent");
    let isFailPersistence = false;
    let persistCalls = 0;
    let persistedDisabledAgentRoles: readonly string[] = [];
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            persistedDisabledAgentRoles = ROUTING_POLICY.runtimeState().disabledAgentRoles;
            if (isFailPersistence) throw new Error("disk failure");
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        ROUTING_POLICY.setAgentEnabled("worker", true);
        setExecutionContractForTests({
            ...priorContract,
            roles: {
                ...priorContract.roles,
                "unrouted-agent": { mcp: [] }
            }
        });

        const collection = await call("GET", AGENTS_OPERATION_PATH, {
            actor: "viewer-a"
        });
        assert.equal(collection.response.statusCode, 200);
        assert.equal(collection.body.data.readOnly, false);
        const worker = collection.body.data.agents.find((agent: { role: string }) => agent.role === "worker");
        assert.deepEqual(worker.enablement, {
            kind: "observed",
            enabled: true,
            mutable: true,
            revision: (await callAgentDetail("worker", { actor: "viewer-a" })).body.enablement.revision
        });

        // Every role declared in the execution contract automatically receives a
        // contract-derived `autodev/<role>` router alias without static role config.
        const dynamicRole = await callAgentDetail("unrouted-agent", { actor: "viewer-a" });
        assert.equal(dynamicRole.response.statusCode, 200);
        assert.equal(dynamicRole.body.enablement.kind, "observed");
        assert.equal(dynamicRole.body.enablement.enabled, true);
        assert.equal(dynamicRole.body.enablement.mutable, true);
        assert.match(dynamicRole.body.enablement.revision, /^[0-9a-f]{64}$/u);

        const initial = await callAgentDetail("worker", { actor: "viewer-a" });
        const initialRevision = initial.body.enablement.revision;

        const { result: denied, lines: denialAudit } = await captureAudit(() =>
            callAgentEnablementOperation("worker", "viewer-a", { enabled: false, expectedRevision: initialRevision })
        );
        assert.deepEqual(
            denialAudit.map((line) => JSON.parse(line)).map(({ action, resource, outcome, reason }) => ({ action, resource, outcome, reason })),
            [{ action: "patch_agent_enablement", resource: "/control/agents", outcome: "denied", reason: "operator_required" }]
        );
        assert.equal(denied.response.statusCode, 403);
        assert.equal(ROUTING_POLICY.isAgentEnabled("worker"), true);

        const missingRevision = await callAgentEnablementOperation("worker", "operator-a", { enabled: false });
        assert.equal(missingRevision.response.statusCode, 400);
        const unknownAgent = await callAgentEnablementOperation("unknown-agent", "operator-a", {
            enabled: false,
            expectedRevision: initialRevision
        });
        assert.equal(unknownAgent.response.statusCode, 404);
        const staleDynamicRole = await callAgentEnablementOperation("unrouted-agent", "operator-a", {
            enabled: false,
            expectedRevision: "0".repeat(64)
        });
        assert.equal(staleDynamicRole.response.statusCode, 409);
        assert.equal(staleDynamicRole.body.error.code, "autodev_control_api_agent_enablement_conflict");

        const changed = await callAgentEnablementOperation("worker", "operator-a", {
            enabled: false,
            expectedRevision: initialRevision
        });
        assert.equal(changed.response.statusCode, 200);
        assert.equal(changed.body.enabled, false);
        assert.equal(changed.body.previous, true);
        assert.equal(changed.body.actor, "operator-a");
        assert.notEqual(changed.body.revision, initialRevision);
        assert.equal(changed.body.reconciliation.status.convergence, "converged");
        assert.deepEqual(persistedDisabledAgentRoles, ["worker"]);
        assert.deepEqual(ROUTING_POLICY.assignmentFor("claude", "subagent") ?? null, previousAssignment ?? null);

        const staleRevision = await callAgentEnablementOperation("worker", "operator-a", {
            enabled: true,
            expectedRevision: initialRevision
        });
        assert.equal(staleRevision.response.statusCode, 409);
        assert.equal(staleRevision.body.error.code, "autodev_control_api_agent_enablement_conflict");
        assert.equal(persistCalls, 1);
        assert.equal(ROUTING_POLICY.isAgentEnabled("worker"), false);

        const reenabled = await callAgentEnablementOperation("worker", "operator-a", {
            enabled: true,
            expectedRevision: changed.body.revision
        });
        assert.equal(reenabled.response.statusCode, 200);
        assert.equal(reenabled.body.enabled, true);
        assert.notEqual(reenabled.body.revision, initialRevision);
        const reconciled = await callAgentDetail("worker", { actor: "viewer-a" });
        assert.equal(reconciled.body.convergence, "converged");

        const staleAfterRoundTrip = await callAgentEnablementOperation("worker", "operator-a", {
            enabled: false,
            expectedRevision: initialRevision
        });
        assert.equal(
            staleAfterRoundTrip.response.statusCode,
            409,
            "a stale revision conflicts even after the enablement value returns to its old value"
        );
        assert.equal(persistCalls, 2);

        const disabledAgain = await callAgentEnablementOperation("worker", "operator-a", {
            enabled: false,
            expectedRevision: reenabled.body.revision
        });
        assert.equal(disabledAgain.response.statusCode, 200);
        assert.equal(disabledAgain.body.enabled, false);

        ROUTING_POLICY.setAgentEnabled("worker", true);
        const drifted = await callAgentDetail("worker", { actor: "viewer-a" });
        assert.equal(drifted.body.convergence, "pending", "the current runtime state must be compared with the last observed apply");
        ROUTING_POLICY.setAgentEnabled("worker", false);

        const disabled = await callAgentDetail("worker", { actor: "viewer-a" });
        isFailPersistence = true;
        const failed = await callAgentEnablementOperation("worker", "operator-a", {
            enabled: true,
            expectedRevision: disabled.body.enablement.revision
        });
        assert.equal(failed.response.statusCode, 500);
        assert.equal(ROUTING_POLICY.isAgentEnabled("worker"), false);
        assert.equal(persistCalls, 4);
    } finally {
        setExecutionContractForTests(priorContract);
        ROUTING_POLICY.restoreRuntimeState(previousPolicyState);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("Agent detail and mutation paths canonicalize role aliases before applying policy", async () => {
    const saved = saveEnvironment();
    const previousPolicyState = ROUTING_POLICY.runtimeState();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        ROUTING_POLICY.setAgentEnabled("worker", true);
        const detail = await callAgentDetail("WORKER", { actor: "viewer-a" });
        assert.equal(detail.response.statusCode, 200);
        assert.equal(detail.body.role, "worker");

        const changed = await callAgentEnablementOperation("WORKER", "operator-a", {
            enabled: false,
            expectedRevision: detail.body.enablement.revision
        });
        assert.equal(changed.response.statusCode, 200);
        assert.equal(changed.body.role, "worker");
        assert.equal(ROUTING_POLICY.isAgentEnabled("worker"), false);
    } finally {
        ROUTING_POLICY.restoreRuntimeState(previousPolicyState);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("concurrent Agent enablement writes compare revisions after the prior persist completes", async () => {
    const saved = saveEnvironment();
    const previousPolicyState = ROUTING_POLICY.runtimeState();
    const { promise: firstPersist, resolve: releaseFirstPersist } = Promise.withResolvers<boolean>();
    const { promise: firstPersistStarted, resolve: signalFirstPersist } = Promise.withResolvers<void>();
    let persistCalls = 0;
    let firstPatch: Promise<any> | null = null;
    let secondPatch: Promise<any> | null = null;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            if (persistCalls === 1) {
                signalFirstPersist();
                return firstPersist;
            }
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        ROUTING_POLICY.setAgentEnabled("worker", true);
        const initial = await callAgentDetail("worker", { actor: "viewer-a" });
        firstPatch = callAgentEnablementOperation("worker", "operator-a", {
            enabled: false,
            expectedRevision: initial.body.enablement.revision
        });
        await firstPersistStarted;

        // A read can see the in-flight desired value, but a second mutation for
        // this role must wait until that value has either persisted or rolled back.
        const inFlight = await callAgentDetail("worker", { actor: "viewer-a" });
        assert.equal(inFlight.body.enablement.enabled, false);
        secondPatch = callAgentEnablementOperation("worker", "operator-a", {
            enabled: true,
            expectedRevision: inFlight.body.enablement.revision
        });
        const nextTurn = Promise.withResolvers<void>();
        setImmediate(nextTurn.resolve);
        await nextTurn.promise;
        assert.equal(persistCalls, 1);

        releaseFirstPersist(true);
        const [first, second] = await Promise.all([firstPatch, secondPatch]);
        assert.equal(first.response.statusCode, 200);
        assert.equal(second.response.statusCode, 200);
        assert.equal(ROUTING_POLICY.isAgentEnabled("worker"), true);
        assert.equal(persistCalls, 2);
    } finally {
        releaseFirstPersist(true);
        await Promise.all([firstPatch, secondPatch].filter(Boolean));
        ROUTING_POLICY.restoreRuntimeState(previousPolicyState);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("Control API surfaces all 13 typed resource families", async () => {
    const saved = saveEnvironment();
    try {
        configure();

        const agentsOperation = await call("GET", AGENTS_OPERATION_PATH, { actor: "viewer-a" });
        assert.equal(agentsOperation.response.statusCode, 200, "an authenticated viewer may read agents");
        assert.equal(agentsOperation.body.data.schema, CONTROL_API_AGENTS_SCHEMA_ID);
        const invalidAgentsInput = await call("GET", `${AGENTS_OPERATION_PATH}?unexpected=true`, { actor: "viewer-a" });
        assert.equal(invalidAgentsInput.response.statusCode, 400, "the authenticated gateway rejects unknown operation input");
        const agents = agentsOperation.body.data;
        assert.ok(agents.totalAgents > 0);
        // The contract was read, so the count over its roles is a count.
        assert.equal(agents.executionContractObserved, true);
        assert.ok(Array.isArray(agents.agents));
        const configuredAgent = agents.agents.find((agent: { role: string }) => agent.role === "orchestrator");
        assert.ok(configuredAgent);
        assert.equal(configuredAgent.status, "configured", "configuration without successful provider health evidence is not ready");
        assert.equal(configuredAgent.valid, true);
        // No enablement change was applied, so the declared default (enabled) is
        // compared against the router's live admission, which agrees.
        assert.equal(configuredAgent.convergence, "converged");

        const agentDetail = await callAgentDetail("orchestrator", { actor: "viewer-a" });
        assert.equal(agentDetail.response.statusCode, 200);
        assert.equal(agentDetail.body.schema, "autodev-control-agent-detail-v3");
        assert.equal(agentDetail.body.role, "orchestrator");
        assert.equal(agentDetail.body.kind, "orchestrator");
        assert.equal(agentDetail.body.status, "configured");
        assert.equal(agentDetail.body.valid, true);
        assert.equal(agentDetail.body.convergence, "converged");

        const unknownAgent = await callAgentDetail("nonexistent-role-xyz", { actor: "viewer-a" });
        assert.equal(unknownAgent.response.statusCode, 404);

        // 5. MCP declarations are exposed through the canonical Incur operation.
        const mcps = await callMcpCatalog({
            actor: "viewer-a"
        });
        assert.equal(mcps.response.statusCode, 200);
        assert.equal(mcps.body.schema, "autodev-control-mcps-v3");
        assert.equal(mcps.body.source, ".rulesync/mcp.jsonc");
        assert.equal(mcps.body.valid, true);
        assert.ok(mcps.body.servers.some((server: { name: string }) => server.name === "lsp"));
        assert.equal(
            mcps.body.servers.some((server: { name: string }) => server.name === "autodev_spawn"),
            false
        );
        const expectedNonOrchestratorOverrides = [
            { target: "antigravity-cli", enabled: false },
            { target: "claudecode", enabled: false },
            { target: "claudedesktop", enabled: false },
            { target: "codexcli", enabled: false, defaultToolsApprovalMode: "approve" },
            { target: "copilotcli", enabled: false }
        ];
        const context7 = mcps.body.servers.find((server: { name: string }) => server.name === "context7");
        assert.ok(context7);
        assert.equal(context7.enabled, true);
        assert.deepEqual(context7.targetOverrides, expectedNonOrchestratorOverrides);
        const googleDeveloperKnowledge = mcps.body.servers.find((server: { name: string }) => server.name === "googleDeveloperKnowledge");
        assert.ok(googleDeveloperKnowledge);
        assert.equal(googleDeveloperKnowledge.enabled, true);
        assert.equal(googleDeveloperKnowledge.url, "https://developerknowledge.googleapis.com/mcp");
        assert.deepEqual(googleDeveloperKnowledge.targetOverrides, expectedNonOrchestratorOverrides);
        const exa = mcps.body.servers.find((server: { name: string }) => server.name === "exa");
        assert.ok(exa);
        assert.equal(exa.enabled, true);
        assert.equal(exa.url, "https://mcp.exa.ai/mcp");
        assert.deepEqual(exa.targetOverrides, expectedNonOrchestratorOverrides);
        // The public MCP catalog omits authentication headers and env var names
        // so no credential or auth reference leaks into the listing.
        assert.doesNotMatch(JSON.stringify(mcps.body), /CONTEXT7_API_KEY|GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY|MCP_TOKEN|bearer_token/u);
        // The canonical launch declaration carries the environment reference in
        // httpHeaders rather than a credential value.
        const declaredCodexLaunch = new RuleSyncRepository().loadMcpLaunchState("codexcli");
        assert.equal(declaredCodexLaunch.valid, true);
        const declaredGdk = declaredCodexLaunch.servers.find((server) => server.name === "googleDeveloperKnowledge");
        assert.ok(declaredGdk);
        assert.deepEqual(declaredGdk.httpHeaders, {
            "X-Goog-Api-Key": "${GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY}"
        });

        // 5. Tools: composite read model joining RuleSync MCP declarations with
        // the execution-contract role projection; per-tool historical use/error
        // evidence lives on the dedicated Usage path and is not synthesized here.
        const tools = await callToolsCatalog({
            actor: "viewer-a"
        });
        assert.equal(tools.response.statusCode, 200);
        assert.equal(tools.body.schema, "autodev-control-tools-v2");
        assert.equal(tools.body.source, ".rulesync/mcp.jsonc");
        assert.equal(tools.body.readOnly, true);
        assert.ok(["complete", "partial"].includes(tools.body.coverage));
        assert.equal(tools.body.validity, "valid");
        assert.equal(tools.body.usageLink, "/usage");
        assert.equal(typeof tools.body.totalTools, "number");
        const webSearch = tools.body.tools.find(
            (tool: { name: string; source: string; sourceAuthority: string }) =>
                tool.name === "web_search" && tool.source === "native" && tool.sourceAuthority === "codex-native"
        );
        assert.equal(webSearch, undefined);
        const appTool = tools.body.tools.find(
            (tool: { name: string; source: string; sourceAuthority: string }) =>
                tool.name === "request_user_input" && tool.source === "plugin" && tool.sourceAuthority === "rulesync-plugin"
        );
        assert.ok(appTool);
        assert.deepEqual(appTool.exposedRoles, []);
        assert.equal("status" in appTool, false);
        // The RuleSync plugin entry for codex_app surfaces through the
        // composite catalog so the Console can pivot to its canonical edit
        // surface (MCP codex_app) without inventing per-tool evidence.
        assert.ok(
            tools.body.tools.some(
                (tool: { source: string; sourceAuthority: string; server?: string }) =>
                    tool.source === "plugin" && tool.sourceAuthority === "rulesync-plugin" && tool.server === "codex_app"
            )
        );
        // The payload must never invent per-tool use/error evidence.
        assert.ok(tools.body.tools.every((tool: { usage?: unknown }) => tool.usage === undefined));

        // 6. Skills
        const skills = await callIncurReadOperation(
            SKILLS_OPERATION_PATH,
            {},
            {
                actor: "viewer-a"
            }
        );
        assert.equal(skills.response.statusCode, 200);
        assert.equal(skills.body.schema, "autodev-control-skills-v2");
        assert.equal(skills.body.source, ".rulesync/skills+execution-contract");
        // The skill catalogue is repository-owned: its role assignments live in
        // the execution contract and its canonical source lives in the RuleSync
        // catalogue, and both are changed in the repository. The collection is
        // read-only.
        assert.equal(skills.body.readOnly, true);
        const canonicalSkills = new RuleSyncRepository().loadSkills();
        assert.equal(canonicalSkills.valid, true);
        assert.equal(skills.body.valid, true);
        assert.deepEqual(
            skills.body.skills.map((skill: { name: string; description: string; path: string }) => ({
                name: skill.name,
                description: skill.description,
                path: skill.path
            })),
            canonicalSkills.skills
        );
        const executionRoles = getDefaultExecutionContract().roles ?? {};
        const declaredRoles = Object.keys(executionRoles).sort(STRING_COLLATOR.compare);
        for (const skill of skills.body.skills as readonly { name: string; roles: readonly string[]; roleAssignment: string }[]) {
            const namedBy = declaredRoles.filter((role) => {
                const named = executionRoles[role]?.skills;
                return Array.isArray(named) && named.includes(skill.name);
            });
            assert.equal(skill.roleAssignment === "explicit" || namedBy.length === 0, true, skill.name);
            // A skill this repository installs with no role list is open to every role.
            assert.deepEqual(skill.roles, skill.roleAssignment === "default" ? declaredRoles : namedBy, skill.name);
        }
        assert.deepEqual(skills.body.unresolvedAssignments, []);

        const hooksOperation = await call("GET", HOOKS_OPERATION_PATH, { actor: "viewer-a" });
        assert.equal(hooksOperation.response.statusCode, 200, "an authenticated viewer may read hooks");
        assert.equal(hooksOperation.body.data.schema, CONTROL_API_HOOKS_SCHEMA_ID);
        const invalidHooksInput = await call("GET", `${HOOKS_OPERATION_PATH}?unexpected=true`, { actor: "viewer-a" });
        assert.equal(invalidHooksInput.response.statusCode, 400, "the authenticated gateway rejects unknown operation input");
        const hooks = hooksOperation.body.data;
        assert.equal(hooks.readOnly, true);
        assert.equal(hooks.valid, true);
        assert.equal(hooks.target, "codexcli");
        assert.ok(
            typeof hooks.revision === "string" && hooks.revision.length > 0,
            "the hook declaration publishes the revision a write compares against"
        );
        assert.ok(Array.isArray(hooks.events) && hooks.events.length > 0, "the hook declaration publishes the events the target receives");

        // 8. Permissions
        const permissions = await callIncurReadOperation(
            PERMISSIONS_OPERATION_PATH,
            {},
            {
                actor: "viewer-a"
            }
        );
        assert.equal(permissions.response.statusCode, 200);
        assert.equal(permissions.body.schema, CONTROL_API_PERMISSIONS_SCHEMA_ID);
        assert.equal(permissions.body.readOnly, true);
        const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
        const permissionsPath = join(repositoryRoot, ".rulesync", "permissions.jsonc");
        const permissionsSource = readFileSync(permissionsPath, "utf8");
        const permissionsRaw = permissionsSource
            .split("\n")
            .filter((line) => !line.trimStart().startsWith("//"))
            .join("\n");
        const canonicalPolicy = (
            JSON.parse(permissionsRaw) as {
                codexcli: {
                    approval_policy: string;
                    approvals_reviewer: string;
                    tools: { web_search: boolean };
                };
            }
        ).codexcli;
        assert.equal(permissions.body.policy.approvalPolicy, canonicalPolicy.approval_policy);
        assert.equal(permissions.body.policy.approvalsReviewer, canonicalPolicy.approvals_reviewer);
        assert.equal(permissions.body.policy.webSearch, canonicalPolicy.tools.web_search);
        assert.equal(permissions.body.policyStatus, "valid");
        assert.ok(
            typeof permissions.body.revision === "string" && permissions.body.revision.length === 64,
            "the permission policy publishes the observed source revision"
        );

        // The effective capability matrix must be a real projection of the
        // execution contract, not an absent value the Console would render as
        // "None". It is the same join `/control/agents` exposes, so a role's
        // permissions page can never contradict its Agents row.
        assert.ok(Object.keys(permissions.body.rolePermissions).length > 0, "rolePermissions must project at least one role");
        for (const [role, entry] of Object.entries(permissions.body.rolePermissions) as Array<[string, Record<string, unknown>]>) {
            assert.ok(Array.isArray(entry.mcp), `role ${role} must project an mcp list`);
            assert.ok(Array.isArray(entry.skills), `role ${role} must project a skills list`);
            assert.ok(
                (entry.mcp as unknown[]).every((value) => typeof value === "string"),
                `role ${role} mcp entries must be strings`
            );
            assert.ok(
                (entry.skills as unknown[]).every((value) => typeof value === "string"),
                `role ${role} skill entries must be strings`
            );
            assert.equal(typeof entry.readOnly, "boolean", `role ${role} must publish readOnly boolean`);
        }
        assert.equal(permissions.body.rolePermissions.orchestrator?.readOnly, false);
        assert.equal(permissions.body.rolePermissions.explorer?.readOnly, true);
        const agentsForComparison = await call("GET", AGENTS_OPERATION_PATH, {
            actor: "viewer-a"
        });
        for (const agent of agentsForComparison.body.data.agents) {
            const entry = permissions.body.rolePermissions[agent.role];
            assert.ok(entry, `agent ${agent.role} must have a permissions matrix entry`);
            assert.deepEqual(entry.skills, agent.skills, `role ${agent.role} skills must match its agent record`);
            assert.deepEqual(entry.mcp, agent.mcps, `role ${agent.role} mcp servers must match its agent record`);
        }

        // 9. Prompts collection and detail
        const prompts = await callIncurReadOperation(
            PROMPTS_OPERATION_PATH,
            {},
            {
                actor: "viewer-a"
            }
        );
        assert.equal(prompts.response.statusCode, 200);
        assert.equal(prompts.body.schema, "autodev-control-prompts-v2");
        assert.equal(prompts.body.valid, true);
        assert.equal(prompts.body.source, ".rulesync/commands");
        assert.ok(prompts.body.totalCommands > 0);

        const promptDetail = await callIncurReadOperation(
            PROMPT_DETAIL_OPERATION_PATH,
            { name: "dry" },
            {
                actor: "viewer-a"
            }
        );
        assert.equal(promptDetail.response.statusCode, 200);
        assert.equal(promptDetail.body.schema, "autodev-control-prompt-detail-v4");
        assert.equal(promptDetail.body.name, "dry");

        const unknownPrompt = await callIncurReadOperation(PROMPT_DETAIL_OPERATION_PATH, { name: "nonexistent-prompt-xyz" }, { actor: "viewer-a" });
        assert.equal(unknownPrompt.response.statusCode, 404);

        // 10. Workspaces
        const workspaces = await call("GET", CONTROL_API_PATHS.operations + "/list-workspace-catalog", {
            actor: "viewer-a"
        });
        assert.equal(workspaces.response.statusCode, 200);
        assert.equal(workspaces.body.ok, true);
        assert.equal(workspaces.body.data.schema, CONTROL_API_WORKSPACES_SCHEMA_ID);

        // 11. Routing
        const routing = await callIncurReadOperation(
            ROUTING_OPERATION_PATH,
            {},
            {
                actor: "viewer-a"
            }
        );
        assert.equal(routing.response.statusCode, 200);
        assert.equal(routing.body.schema, CONTROL_API_ROUTING_SCHEMA_ID);
        assert.ok(Array.isArray(routing.body.routes));
        // The routing read publishes the effective allocation verdict: which
        // provider would serve a role, and why every other one was refused.
        const routingResponse = controlApiRoutingResponseSchema.parse(routing.body);
        assert.ok(routingResponse.allocation.length > 0);
        const roles = new Set(routingResponse.allocation.map((entry) => entry.role));
        assert.ok(roles.has("orchestrator"));
        assert.ok(roles.has("smart"));
        for (const entry of routingResponse.allocation) {
            controlApiAllocationSchema.parse(entry);
            for (const candidate of entry.candidates) {
                if (candidate.status !== "excluded") continue;
                assert.ok(candidate.reason, `${entry.role}/${candidate.provider} is excluded without a reason`);
                assert.ok(candidate.detail, `${entry.role}/${candidate.provider} is excluded without a detail`);
            }
        }

        // 12. Runtime
        const runtime = await call("GET", CONTROL_API_PATHS.operations + "/get-runtime-status", {
            actor: "viewer-a"
        });
        assert.equal(runtime.response.statusCode, 200);
        assert.equal(runtime.body.ok, true);
        const runtimeStatus = runtime.body.data as Record<string, unknown>;
        assert.equal(runtimeStatus.schema, "autodev-control-runtime-v3");

        // 13. GitHub: parsed workflow definitions/triggers only; never live
        // Actions API facts.
        const github = await call("GET", GITHUB_WORKFLOWS_CONTROL_PATH, {
            actor: "viewer-a"
        });
        assert.equal(github.response.statusCode, 200);
        const githubData = github.body.data as Record<string, unknown>;
        assert.equal(githubData.schema, "autodev-control-github-v2");
        assert.equal(githubData.source, ".github/workflows");
        assert.equal(githubData.readOnly, false);
        assert.equal((githubData.capabilities as { workflowEnablement: { available: boolean } }).workflowEnablement.available, false);
        assert.equal((githubData.capabilities as { managedJobEnablement: { available: boolean } }).managedJobEnablement.available, false);
        assert.equal((githubData.scheduling as { status: string }).status, "valid");
        assert.equal(githubData.catalogStatus, "valid");
        assert.equal(githubData.runtimeFactsAvailable, false);
        assert.ok(Array.isArray(githubData.workflows));
        const scheduler = (githubData.workflows as { id: string; schedules: string[]; events: string[] }[]).find(
            (workflow: { id: string }) => workflow.id === "_scheduler.yml"
        );
        assert.ok(scheduler);
        assert.deepEqual(scheduler.schedules, ["*/15 * * * *"]);
        assert.ok(scheduler.events.includes("workflow_dispatch"));

        const githubMutation = await call("PATCH", GITHUB_WORKFLOWS_CONTROL_PATH, {
            actor: "operator-a",
            body: {}
        });
        assert.equal(githubMutation.response.statusCode, 405);
    } finally {
        restoreEnvironment(saved);
    }
});

test("Agent readiness uses observed provider health rather than configuration alone", async () => {
    const saved = saveEnvironment();
    const previousPolicyState = ROUTING_POLICY.runtimeState();
    const routeCredentialKeys: string[] = [...new Set(ROUTES.flatMap((route) => (typeof route.envKey === "string" ? [route.envKey] : [])))];
    const previousRouteCredentials = Object.fromEntries(routeCredentialKeys.map((key) => [key, process.env[key]]));
    try {
        configure();
        for (const key of routeCredentialKeys) {
            process.env[key] = "provider-health-fixture-credential";
        }
        ROUTING_POLICY.setAgentEnabled("worker", true);

        const health = (overrides: Partial<ControlApiProviderHealth> = {}): ControlApiProviderHealth => ({
            cooldown: null,
            failureStreak: 0,
            probeFailureStreak: 0,
            lastCheck: null,
            inFlightRequests: 0,
            attempts: 0,
            successes: 0,
            failures: 0,
            lastSuccessAt: null,
            lastFailure: null,
            ...overrides
        });
        const healthy: Record<string, ControlApiProviderHealth> = Object.fromEntries(
            ROUTES.map((route) => [
                route.provider,
                health({
                    attempts: 1,
                    successes: 1,
                    lastSuccessAt: "2026-10-19T12:00:00.000Z"
                })
            ])
        );
        setControlApiProviderHealthSource(() => healthy);
        const ready = await callAgentDetail("worker", {
            actor: "viewer-a"
        });
        assert.equal(ready.body.status, "ready");

        setControlApiProviderHealthSource(() => ({}));
        const unobserved = await callAgentDetail("worker", {
            actor: "viewer-a"
        });
        assert.equal(unobserved.body.status, "configured");

        setControlApiProviderHealthSource(() =>
            Object.fromEntries(
                ROUTES.map((route) => [
                    route.provider,
                    health({
                        cooldown: {
                            kind: "probe",
                            failureClass: "probe_unavailable",
                            until: "2026-10-19T12:05:00.000Z",
                            resetsAt: null,
                            lastResortEligible: false
                        },
                        probeFailureStreak: 1
                    })
                ])
            )
        );
        const unavailable = await callAgentDetail("worker", { actor: "viewer-a" });
        assert.equal(unavailable.body.status, "unavailable");
    } finally {
        setControlApiProviderHealthSource(null);
        ROUTING_POLICY.restoreRuntimeState(previousPolicyState);
        for (const key of routeCredentialKeys) {
            const value = previousRouteCredentials[key];
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        restoreEnvironment(saved);
    }
});

test("Control API prompts listing projects the canonical RuleSyncRepository.loadCommands output", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        const commandState = new RuleSyncRepository().loadCommands();
        assert.equal(commandState.valid, true);
        const expectedCommands = commandState.commands.map((command) => ({
            name: command.name,
            path: command.path,
            ...(command.description !== undefined && {
                description: command.description
            })
        }));
        assert.ok(expectedCommands.length > 0);

        const prompts = await callIncurReadOperation(
            PROMPTS_OPERATION_PATH,
            {},
            {
                actor: "viewer-a"
            }
        );
        assert.equal(prompts.response.statusCode, 200);
        assert.equal(prompts.body.schema, "autodev-control-prompts-v2");
        assert.equal(prompts.body.source, ".rulesync/commands");
        assert.equal(prompts.body.valid, true);
        // The commands are repository-owned: a canonical command is changed in
        // its repository source and reconciled by the standard workflow, so the
        // collection is read-only.
        assert.equal(prompts.body.readOnly, true);
        assert.equal(prompts.body.totalCommands, expectedCommands.length);
        assert.deepEqual(prompts.body.commands, expectedCommands);

        // The listing projection must strip content so it matches what
        // RuleSyncRepository.loadCommands returns without exposing file bodies.
        for (const command of prompts.body.commands) {
            assert.equal(Object.hasOwn(command, "content"), false);
            assert.deepEqual(Object.keys(command).sort(STRING_COLLATOR.compare), ["description", "name", "path"]);
        }
    } finally {
        restoreEnvironment(saved);
    }
});

test("the prompts catalogue says when its role prompts were not read", async () => {
    const saved = saveEnvironment();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-prompts-role-source-control-"));
    try {
        configure();
        const commandsDirectory = join(repositoryRoot, ".rulesync", "commands");
        mkdirSync(commandsDirectory, { recursive: true });
        await writeFileSync(join(commandsDirectory, "audit.md"), "---\ntargets: [codexcli]\ndescription: Review source.\n---\n\n# Audit\n");
        const options = { repositoryRoot };

        // A repository with no role-prompt directory holds no role prompt, and
        // that is an observation: the directory's absence was seen.
        const withoutDirectory = await callIncurReadOperation(PROMPTS_OPERATION_PATH, {}, { actor: "viewer-a", ...options });
        assert.equal(withoutDirectory.response.statusCode, 200);
        assert.deepEqual(withoutDirectory.body.rolePrompts, []);

        // A directory that cannot be listed is a different fact: the list of role
        // prompts is not known. It used to be published as an empty list, which
        // claimed the repository holds no role prompt -- a claim about the read
        // rather than about the repository.
        const rolesPath = join(repositoryRoot, ".rulesync", "subagents");
        mkdirSync(join(repositoryRoot, ".rulesync"), { recursive: true });
        await writeFileSync(rolesPath, "not a directory\n");
        const unreadable = await callIncurReadOperation(PROMPTS_OPERATION_PATH, {}, { actor: "viewer-a", ...options });
        assert.equal(unreadable.response.statusCode, 200);
        assert.equal(unreadable.body.rolePrompts, null);
        // The command catalogue was read, so its own count is still a measurement.
        assert.equal(unreadable.body.valid, true);
        assert.equal(unreadable.body.totalCommands, 1);
    } finally {
        rmSync(repositoryRoot, { recursive: true, force: true });
        restoreEnvironment(saved);
    }
});

test("Control API exposes bounded Git prompt history and selected-version diff as read-only data", async () => {
    const saved = saveEnvironment();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-prompt-history-control-"));
    try {
        configure();
        const commandsDirectory = join(repositoryRoot, ".rulesync", "commands");
        mkdirSync(commandsDirectory, { recursive: true });
        const commandPath = join(commandsDirectory, "audit.md");
        const canonical = "---\ntargets: [codexcli]\ndescription: Review source.\n---\n\n# Audit\n\nReview the source.\n";
        await writeFileSync(commandPath, canonical);
        execFileSync("git", ["-C", repositoryRoot, "init", "-q"]);
        execFileSync("git", ["-C", repositoryRoot, "config", "user.name", "Tests"]);
        execFileSync("git", ["-C", repositoryRoot, "config", "user.email", "tests@example.invalid"]);
        execFileSync("git", ["-C", repositoryRoot, "add", ".rulesync/commands/audit.md"]);
        execFileSync("git", ["-C", repositoryRoot, "commit", "-q", "-m", "Initial command"]);
        await writeFileSync(commandPath, canonical.replace("Review the source.", "Review the current source."));

        const options = { repositoryRoot };
        const list = await callIncurReadOperation(PROMPT_VERSIONS_OPERATION_PATH, { name: "audit" }, { actor: "viewer-a", ...options });
        assert.equal(list.response.statusCode, 200);
        assert.equal(list.body.schema, "autodev-control-prompt-versions-v2");
        assert.equal(list.body.name, "audit");
        assert.equal(list.body.status, "available");
        assert.equal(list.body.hasMore, false);
        assert.equal(list.body.offset, 0);
        assert.equal(list.body.limit, 20);
        assert.equal(list.body.versions.length, 1);
        const revision = list.body.versions[0].versionHash as string;

        const version = await callIncurReadOperation(
            PROMPT_VERSION_OPERATION_PATH,
            { name: "audit", versionHash: revision },
            { actor: "viewer-a", ...options }
        );
        assert.equal(version.response.statusCode, 200);
        assert.equal(version.body.schema, "autodev-control-prompt-version-v1");
        assert.equal(version.body.name, "audit");
        assert.equal(version.body.versionHash, revision);
        assert.equal(version.body.content, canonical);
        assert.match(version.body.diff, /-Review the source\./u);
        assert.match(version.body.diff, /\+Review the current source\./u);

        const mutation = await call("PATCH", `${PROMPT_VERSION_OPERATION_PATH}?name=audit&versionHash=${revision}`, {
            actor: "operator-a",
            body: {},
            ...options
        });
        assert.equal(mutation.response.statusCode, 405);
        assert.equal(mutation.response.headers.allow, "GET");

        const unavailableRepository = mkdtempSync(join(tmpdir(), "autodev-prompt-history-no-git-"));
        try {
            const noGitCommands = join(unavailableRepository, ".rulesync", "commands");
            mkdirSync(noGitCommands, { recursive: true });
            writeFileSync(join(noGitCommands, "audit.md"), "---\ndescription: Review source.\n---\n\n# Audit\n");
            const unavailable = await callIncurReadOperation(
                PROMPT_VERSIONS_OPERATION_PATH,
                { name: "audit" },
                { actor: "viewer-a", repositoryRoot: unavailableRepository }
            );
            assert.equal(unavailable.response.statusCode, 200);
            assert.equal(unavailable.body.status, "unavailable");
            assert.deepEqual(unavailable.body.versions, []);
        } finally {
            rmSync(unavailableRepository, { recursive: true, force: true });
        }
    } finally {
        restoreEnvironment(saved);
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("Control API pages prompt history and opens a revision from an older page", async () => {
    // The history is one ordered list, so the page is a window onto it. A
    // revision the operator reached by paging back is older than the newest
    // page, and it has to open: the page is how the operator found it, not a
    // limit on which revisions exist.
    const saved = saveEnvironment();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-prompt-history-page-control-"));
    try {
        configure();
        const commandsDirectory = join(repositoryRoot, ".rulesync", "commands");
        mkdirSync(commandsDirectory, { recursive: true });
        const commandPath = join(commandsDirectory, "audit.md");
        execFileSync("git", ["-C", repositoryRoot, "init", "-q"]);
        execFileSync("git", ["-C", repositoryRoot, "config", "user.name", "Tests"]);
        execFileSync("git", ["-C", repositoryRoot, "config", "user.email", "tests@example.invalid"]);

        const revisions: string[] = [];
        for (let revision = 0; revision < 25; revision += 1) {
            writeFileSync(
                commandPath,
                `---\ntargets: [codexcli]\ndescription: Audit revision ${revision}.\n---\n\n# Audit\n\nRevision ${revision}.\n`
            );
            execFileSync("git", ["-C", repositoryRoot, "add", ".rulesync/commands/audit.md"]);
            execFileSync("git", ["-C", repositoryRoot, "commit", "-q", "-m", `Command revision ${revision}`]);
            revisions.push(
                execFileSync("git", ["-C", repositoryRoot, "rev-parse", "HEAD"], {
                    encoding: "utf8"
                }).trim()
            );
        }

        const options = { repositoryRoot };
        const newest = await callIncurReadOperation(PROMPT_VERSIONS_OPERATION_PATH, { name: "audit" }, { actor: "viewer-a", ...options });
        assert.equal(newest.response.statusCode, 200);
        assert.equal(newest.body.hasMore, true);
        assert.equal(newest.body.offset, 0);
        assert.equal(newest.body.limit, 20);
        assert.equal(newest.body.versions.length, 20);
        assert.equal(newest.body.versions[0].versionHash, revisions[24]);

        const older = await callIncurReadOperation(PROMPT_VERSIONS_OPERATION_PATH, { name: "audit", offset: 20 }, { actor: "viewer-a", ...options });
        assert.equal(older.response.statusCode, 200);
        assert.equal(older.body.hasMore, false);
        assert.equal(older.body.offset, 20);
        assert.equal(older.body.limit, 20);
        assert.equal(older.body.versions.length, 5);
        assert.equal(older.body.versions[0].versionHash, revisions[4]);

        // A revision from the older page opens like any other.
        const oldest = revisions[0];
        assert.ok(oldest);
        const version = await callIncurReadOperation(
            PROMPT_VERSION_OPERATION_PATH,
            { name: "audit", versionHash: oldest },
            { actor: "viewer-a", ...options }
        );
        assert.equal(version.response.statusCode, 200);
        assert.equal(version.body.versionHash, oldest);
        assert.match(version.body.content, /Revision 0\./u);

        // A page the repository cannot answer is refused rather than clamped.
        for (const query of ["offset=-1", "offset=1.5", "offset=abc", "limit=0", "limit=101", "page=2"]) {
            const refused = await callIncurReadOperation(
                PROMPT_VERSIONS_OPERATION_PATH,
                { name: "audit", ...Object.fromEntries(new URLSearchParams(query)) },
                { actor: "viewer-a", ...options }
            );
            assert.equal(refused.response.statusCode, 400, `expected ${query} to be refused`);
            assert.equal(refused.body.error.code, "VALIDATION_ERROR");
        }
    } finally {
        restoreEnvironment(saved);
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("Control API prompt detail serves the canonical command content from RuleSyncRepository.loadCommands", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        const assets = new RuleSyncRepository().loadCommands();
        assert.equal(assets.valid, true);
        assert.ok(assets.commands.length > 0);
        const target = assets.commands[0];
        assert.ok(target);

        const detail = await callIncurReadOperation(PROMPT_DETAIL_OPERATION_PATH, { name: target.name }, { actor: "viewer-a" });
        assert.equal(detail.response.statusCode, 200);
        assert.equal(detail.body.schema, "autodev-control-prompt-detail-v4");
        assert.equal(detail.body.name, target.name);
        assert.equal(detail.body.type, "command");
        assert.equal(detail.body.source, target.path);
        assert.equal(detail.body.content, target.content);
        assert.equal(detail.body.preview, target.prompt);
        assert.equal(detail.body.revision, target.revision);

        // The detail surface contains only canonical content, its revision,
        // the bounded diff summary, and the reconciliation view.
        assert.deepEqual(Object.keys(detail.body).sort(STRING_COLLATOR.compare), [
            "content",
            "diff",
            "name",
            "preview",
            "reconciliation",
            "revision",
            "schema",
            "source",
            "type"
        ]);
    } finally {
        restoreEnvironment(saved);
    }
});

test("a canonical command is read-only: a write is refused and the source is untouched", async () => {
    const saved = saveEnvironment();
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-prompt-control-repository-"));
    const codexHome = mkdtempSync(join(tmpdir(), "autodev-prompt-control-home-"));
    const commandsDirectory = join(repositoryRoot, ".rulesync", "commands");
    try {
        configure();
        cpSync(join(process.cwd(), ".rulesync", "commands"), commandsDirectory, {
            recursive: true
        });
        cpSync(join(process.cwd(), "rulesync.jsonc"), join(repositoryRoot, "rulesync.jsonc"));
        symlinkSync(resolvePath(process.cwd(), "node_modules"), join(repositoryRoot, "node_modules"), "dir");

        const source = new RuleSyncRepository(repositoryRoot).loadCommands();
        assert.equal(source.valid, true);
        const current = source.commands.find((command) => command.name === "dry");
        assert.ok(current);
        const content =
            '---\ntargets: ["*"]\ndescription: Edited through AutoDev Console.\n---\n\n# Edited command\n\nA canonical edit reaches the generated Codex prompt.\n';
        const runtimeOptions = { repositoryRoot, codexHome };

        // A canonical command is repository-owned, so the route reads it and
        // refuses every write. The refusal is the same for every actor: there is
        // no operator role that may write it, because the repository is.
        for (const actor of ["viewer-a", "operator-a"]) {
            const attempt = await call("PATCH", `${PROMPT_DETAIL_OPERATION_PATH}?name=dry`, {
                actor,
                body: { content, expectedRevision: current.revision },
                ...runtimeOptions
            });
            assert.equal(attempt.response.statusCode, 405, actor);
            assert.equal(attempt.response.headers.allow, "GET", actor);
            assert.equal(attempt.body.error.code, "autodev_control_api_method_not_allowed");
        }

        // And the canonical source on disk is exactly as it was.
        const after = new RuleSyncRepository(repositoryRoot).loadCommands().commands.find((command) => command.name === "dry");
        assert.equal(after?.revision, current.revision);
        assert.equal(after?.description, current.description);
    } finally {
        restoreEnvironment(saved);
        rmSync(repositoryRoot, { recursive: true, force: true });
        rmSync(codexHome, { recursive: true, force: true });
    }
});

test("Control API prompt detail serves an unshadowed role prompt from its canonical source file", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        const prompts = await callIncurReadOperation(
            PROMPTS_OPERATION_PATH,
            {},
            {
                actor: "viewer-a"
            }
        );
        assert.equal(prompts.response.statusCode, 200);
        const commandNames = new Set(prompts.body.commands.map((command: { name: string }) => command.name));
        const rolePrompt = prompts.body.rolePrompts.find((entry: { role: string; path: string }) => !commandNames.has(entry.role)) as
            { role: string; path: string } | undefined;
        assert.ok(rolePrompt, "expected at least one role prompt without a command shadow");

        const detail = await callIncurReadOperation(PROMPT_DETAIL_OPERATION_PATH, { name: rolePrompt.role }, { actor: "viewer-a" });
        assert.equal(detail.response.statusCode, 200);
        assert.equal(detail.body.schema, "autodev-control-prompt-detail-v4");
        assert.equal(detail.body.type, "role");
        assert.equal(detail.body.name, rolePrompt.role);
        assert.match(detail.body.revision, /^[a-f0-9]{64}$/u);
        assert.equal(detail.body.source, rolePrompt.path);
        const rolePromptPath = join(process.cwd(), rolePrompt.path);
        const rolePromptContent = readFileSync(rolePromptPath, "utf8");
        assert.equal(detail.body.content, rolePromptContent);
        // The preview is the role's prompt: the declaration's body, without its frontmatter.
        assert.equal(detail.body.preview, parseRuleSyncSubagent(rolePrompt.role, rolePromptContent).prompt);
    } finally {
        restoreEnvironment(saved);
    }
});

test("Control API /control/github surfaces authoritative read-only GitHub Actions runtime state and scoped stats when configured", async () => {
    const saved = saveEnvironment();
    let workspaceDirectory: string | null = null;
    try {
        configure();
        workspaceDirectory = seedConsumerWorkspaceCatalog();
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_mock_token_123";
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";

        const mockFetch: typeof fetch = async (input) => {
            const url = String(input);
            if (url.includes("/actions/workflows/101/runs?")) {
                return Response.json({ total_count: 0, workflow_runs: [] });
            }
            if (url.includes("/actions/workflows")) {
                return Response.json(
                    {
                        total_count: 5,
                        workflows: [
                            {
                                id: 101,
                                name: "scheduler",
                                path: ".github/workflows/_scheduler.yml",
                                state: "active",
                                html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/_scheduler.yml",
                                created_at: "2026-01-01T00:00:00Z",
                                updated_at: "2026-02-01T00:00:00Z"
                            },
                            {
                                id: 102,
                                name: "Agent Invoke",
                                path: ".github/workflows/agent-invoke.yml",
                                state: "disabled_manually",
                                html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/agent-invoke.yml",
                                created_at: "2026-01-01T00:00:00Z",
                                updated_at: "2026-02-01T00:00:00Z"
                            },
                            {
                                id: 103,
                                name: "AutoDev Metrics Dashboard",
                                path: ".github/workflows/metrics-dashboard.yml",
                                state: "disabled_manually",
                                html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/metrics-dashboard.yml",
                                created_at: "2026-01-01T00:00:00Z",
                                updated_at: "2026-02-01T00:00:00Z"
                            },
                            {
                                id: 104,
                                name: "Target Auto-merge",
                                path: ".github/workflows/target-automerge.yml",
                                state: "active",
                                html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/target-automerge.yml",
                                created_at: "2026-01-01T00:00:00Z",
                                updated_at: "2026-02-01T00:00:00Z"
                            },
                            {
                                id: 105,
                                name: "Target PR Janitor",
                                path: ".github/workflows/target-pr-janitor.yml",
                                state: "disabled_inactivity",
                                html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/target-pr-janitor.yml",
                                created_at: "2026-01-01T00:00:00Z",
                                updated_at: "2026-02-01T00:00:00Z"
                            }
                        ]
                    },
                    { status: 200, headers: { "Content-Type": "application/json" } }
                );
            }
            if (url.includes("/actions/runs")) {
                return Response.json(
                    {
                        total_count: 3,
                        workflow_runs: [
                            {
                                id: 5001,
                                name: "scheduler",
                                workflow_id: 101,
                                path: ".github/workflows/_scheduler.yml",
                                head_branch: "main",
                                head_sha: "c47aeaa297b555fbd0b3cf961028bc8ae06485ed",
                                event: "schedule",
                                status: "completed",
                                conclusion: "success",
                                html_url: "https://github.com/SimulatorLife/AutoDev/actions/runs/5001",
                                created_at: "2026-10-04T05:00:00Z",
                                updated_at: "2026-10-04T05:05:00Z",
                                run_attempt: 1
                            },
                            {
                                id: 5002,
                                name: "scheduler",
                                workflow_id: 101,
                                path: ".github/workflows/_scheduler.yml",
                                head_branch: "main",
                                head_sha: "32917704044df54124558718110ec1695f83b0a3",
                                event: "schedule",
                                status: "completed",
                                conclusion: "failure",
                                html_url: "https://github.com/SimulatorLife/AutoDev/actions/runs/5002",
                                created_at: "2026-10-04T04:45:00Z",
                                updated_at: "2026-10-04T04:50:00Z",
                                run_attempt: 1
                            },
                            {
                                id: 5003,
                                name: "Agent Invoke",
                                workflow_id: 102,
                                path: ".github/workflows/agent-invoke.yml",
                                head_branch: "feat/tests",
                                head_sha: "6031b1d2a886961d369f1e9d1e82f05026a4edcc",
                                event: "workflow_call",
                                status: "in_progress",
                                conclusion: null,
                                html_url: "https://github.com/SimulatorLife/AutoDev/actions/runs/5003",
                                created_at: "2026-10-04T05:10:00Z",
                                updated_at: "2026-10-04T05:12:00Z",
                                run_attempt: 1
                            }
                        ]
                    },
                    { status: 200, headers: { "Content-Type": "application/json" } }
                );
            }
            return new Response("Not found", { status: 404 });
        };

        setGithubActionsAdapterForTests(new GithubActionsAdapter({ fetchFn: mockFetch }));

        const result = await call("GET", GITHUB_WORKFLOWS_CONTROL_PATH, {
            actor: "viewer-a"
        });
        assert.equal(result.response.statusCode, 200);
        const githubView = result.body.data as Record<string, unknown>;
        assert.equal(githubView.schema, "autodev-control-github-v2");
        assert.equal(githubView.readOnly, false);
        assert.equal((githubView.capabilities as { workflowEnablement: { available: boolean } }).workflowEnablement.available, false);
        assert.equal((githubView.scheduling as { status: string }).status, "valid");
        assert.equal(githubView.catalogStatus, "valid");
        assert.equal(githubView.runtimeFactsAvailable, true);
        assert.equal(githubView.runtimeStatus, "available");
        assert.equal(githubView.repository, "SimulatorLife/AutoDev");

        // Scoped statistics
        assert.deepEqual(githubView.stats, {
            totalRuns: 3,
            successfulRuns: 1,
            failedRuns: 1,
            inProgressRuns: 1,
            cancelledRuns: 0,
            successRate: 0.5
        });

        const recentRuns = githubView.recentRuns as { id: number }[];
        assert.equal(recentRuns.length, 3);
        assert.equal(recentRuns[0]?.id, 5001);

        // Correlated workflow definitions
        const scheduler = (githubView.workflows as GithubWorkflowRow[]).find((w: { id: string }) => w.id === "_scheduler.yml");
        assert.ok(scheduler);
        assert.equal(scheduler.actionsState, "active");
        assert.equal(scheduler.actionsWorkflowId, 101);
        assert.equal(scheduler.recentRunsCount, 2);
        assert.equal(scheduler.lastRunStatus, "completed");
        assert.equal(scheduler.lastRunConclusion, "success");
        assert.deepEqual(scheduler.schedules, ["*/15 * * * *"]);

        const agentInvoke = (githubView.workflows as GithubWorkflowRow[]).find((w: { id: string }) => w.id === "agent-invoke.yml");
        assert.ok(agentInvoke);
        assert.equal(agentInvoke.actionsState, "disabled_manually");
        assert.equal(agentInvoke.actionsWorkflowId, 102);
        assert.equal(agentInvoke.recentRunsCount, 1);
        assert.equal(agentInvoke.lastRunStatus, "in_progress");
        assert.equal(agentInvoke.lastRunConclusion, null);
    } finally {
        setGithubActionsAdapterForTests(null);
        restoreEnvironment(saved);
        if (workspaceDirectory) rmSync(workspaceDirectory, { recursive: true, force: true });
    }
});

test("GitHub snapshot cache TTL starts after a slow upstream read completes", async () => {
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-github-cache-clock-"));
    const originalNow = Date.now;
    const originalFetch = Object.getOwnPropertyDescriptor(GithubActionsAdapter.prototype, "fetchRuntimeSnapshot");
    const snapshot = {
        workflows: [],
        runs: [],
        stats: {
            totalRuns: 0,
            successfulRuns: 0,
            failedRuns: 0,
            inProgressRuns: 0,
            cancelledRuns: 0,
            successRate: null
        }
    } satisfies Awaited<ReturnType<typeof GithubActionsAdapter.prototype.fetchRuntimeSnapshot>>;
    let now = 1000;
    let fetchCount = 0;
    try {
        mkdirSync(join(repositoryRoot, ".github", "workflows"), {
            recursive: true
        });
        mkdirSync(join(repositoryRoot, "config"), { recursive: true });
        writeFileSync(join(repositoryRoot, ".github", "workflows", "ci.yml"), "name: CI\non:\n  push:\n");
        writeFileSync(
            join(repositoryRoot, "config", "workspaces.json"),
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [
                    {
                        id: "Owner/Repo",
                        baseBranch: "main",
                        enabled: true,
                        agentRoles: null
                    }
                ]
            })
        );
        setGithubActionsAdapterForTests(null);
        Date.now = () => now;
        Object.defineProperty(GithubActionsAdapter.prototype, "fetchRuntimeSnapshot", {
            configurable: true,
            writable: true,
            value: async () => {
                fetchCount += 1;
                // Simulate an upstream operation that outlasts the 15-second cache TTL.
                now += 16_000;
                return snapshot;
            }
        });

        const options = { repository: "Owner/Repo", token: "test-token" };
        const first = await githubWorkflowsView(repositoryRoot, options);
        const second = await githubWorkflowsView(repositoryRoot, options);

        assert.equal(first.runtimeFactsAvailable, true);
        assert.equal(second.runtimeFactsAvailable, true);
        assert.equal(fetchCount, 1);
    } finally {
        Date.now = originalNow;
        if (originalFetch) {
            Object.defineProperty(GithubActionsAdapter.prototype, "fetchRuntimeSnapshot", originalFetch);
        }
        setGithubActionsAdapterForTests(null);
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("Control API /control/github rejects unconfigured workspace repositories", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        process.env.AUTODEV_GITHUB_TOKEN = "ghp_mock_token_123";
        process.env.AUTODEV_GITHUB_REPOSITORY = "UnconfiguredOrg/UntrustedRepo";

        const result = await call("GET", GITHUB_WORKFLOWS_CONTROL_PATH, {
            actor: "viewer-a"
        });
        assert.equal(result.response.statusCode, 200);
        const githubView = result.body.data as Record<string, unknown>;
        assert.equal(githubView.runtimeFactsAvailable, false);
        assert.equal(githubView.runtimeStatus, "invalid");
        assert.equal(githubView.repository, "UnconfiguredOrg/UntrustedRepo");
        assert.equal(githubView.stats, null);
        // The Actions read did not happen, so the runs were never asked for.
        // An empty list here would claim the workflows had never run.
        assert.equal(githubView.recentRuns, null);
        assert.ok(String(githubView.runtimeMessage).includes("not a recognized workspace in config/workspaces.json"));
        // All workflows default to unavailable
        for (const workflow of githubView.workflows as { actionsState: string }[]) {
            assert.equal(workflow.actionsState, "unavailable");
        }
    } finally {
        restoreEnvironment(saved);
    }
});

test("GitHub runtime state rejects disabled workspaces before calling GitHub", async () => {
    const repositoryRoot = mkdtempSync(join(tmpdir(), "autodev-github-disabled-"));
    let fetchCalls = 0;
    try {
        mkdirSync(join(repositoryRoot, ".github", "workflows"), {
            recursive: true
        });
        mkdirSync(join(repositoryRoot, "config"), { recursive: true });
        writeFileSync(join(repositoryRoot, ".github", "workflows", "ci.yml"), "name: CI\non:\n  push:\n");
        writeFileSync(
            join(repositoryRoot, "config", "workspaces.json"),
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [
                    {
                        id: "SimulatorLife/AutoDev",
                        baseBranch: "main",
                        enabled: false,
                        agentRoles: null
                    }
                ]
            })
        );

        const actionsAdapter = new GithubActionsAdapter({
            fetchFn: async () => {
                fetchCalls++;
                return new Response("{}", { status: 200 });
            }
        });
        const result = await githubWorkflowsView(repositoryRoot, {
            actionsAdapter,
            token: "test-token",
            repository: "SimulatorLife/AutoDev"
        });

        assert.equal(result.runtimeFactsAvailable, false);
        assert.equal(result.runtimeStatus, "invalid");
        assert.equal(result.stats, null);
        // The Actions read was refused before it happened, so the runs are not
        // observed rather than empty.
        assert.equal(result.recentRuns, null);
        assert.match(String(result.runtimeMessage), /workspace .* is disabled/u);
        assert.equal(fetchCalls, 0);
    } finally {
        rmSync(repositoryRoot, { recursive: true, force: true });
    }
});

test("Control API /control/github reads public repository Actions data without a token", async () => {
    const saved = saveEnvironment();
    const authorizationHeaders: (string | null)[] = [];
    let workspaceDirectory: string | null = null;
    try {
        configure();
        workspaceDirectory = seedConsumerWorkspaceCatalog();
        delete process.env.AUTODEV_GITHUB_TOKEN;
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";

        const mockFetch: typeof fetch = async (input, init) => {
            authorizationHeaders.push(new Headers(init?.headers).get("authorization"));
            const url = String(input);
            if (url.includes("/actions/workflows")) {
                return Response.json({
                    total_count: 1,
                    workflows: [
                        {
                            id: 101,
                            name: "scheduler",
                            path: ".github/workflows/_scheduler.yml",
                            state: "active",
                            html_url: "https://github.com/SimulatorLife/AutoDev/actions/workflows/_scheduler.yml",
                            created_at: "2026-01-01T00:00:00Z",
                            updated_at: "2026-02-01T00:00:00Z"
                        }
                    ]
                });
            }
            return Response.json({
                total_count: 1,
                workflow_runs: [
                    {
                        id: 5001,
                        name: "Scheduler",
                        workflow_id: 101,
                        path: ".github/workflows/_scheduler.yml",
                        head_branch: "main",
                        head_sha: "abc123",
                        event: "schedule",
                        status: "completed",
                        conclusion: "success",
                        html_url: "https://github.com/SimulatorLife/AutoDev/actions/runs/5001",
                        created_at: "2026-10-04T04:45:00Z",
                        updated_at: "2026-10-04T04:50:00Z",
                        run_attempt: 1
                    }
                ]
            });
        };

        setGithubActionsAdapterForTests(new GithubActionsAdapter({ fetchFn: mockFetch }));

        const result = await call("GET", GITHUB_WORKFLOWS_CONTROL_PATH, {
            actor: "viewer-a"
        });
        assert.equal(result.response.statusCode, 200);
        const githubView = result.body.data as Record<string, unknown>;
        assert.equal(githubView.runtimeFactsAvailable, true);
        assert.equal(githubView.runtimeStatus, "available");
        assert.equal(githubView.repository, "SimulatorLife/AutoDev");
        const stats = githubView.stats as { totalRuns: number; successfulRuns: number };
        assert.equal(stats.totalRuns, 1);
        assert.equal(stats.successfulRuns, 1);
        const recentRuns = githubView.recentRuns as { id: number }[];
        assert.equal(recentRuns.length, 1);
        assert.deepEqual(authorizationHeaders, [null, null]);
        const scheduler = (githubView.workflows as GithubWorkflowRow[]).find((workflow: { id: string }) => workflow.id === "_scheduler.yml");
        assert.ok(scheduler);
        assert.equal(scheduler.actionsState, "active");
        assert.equal(scheduler.recentRunsCount, 1);
        assert.equal(scheduler.lastRunStatus, "completed");
    } finally {
        setGithubActionsAdapterForTests(null);
        restoreEnvironment(saved);
        if (workspaceDirectory) rmSync(workspaceDirectory, { recursive: true, force: true });
    }
});

test("Control API /control/github remains unavailable when no repository is bound", async () => {
    const saved = saveEnvironment();
    let fetchCalls = 0;
    try {
        configure();
        delete process.env.AUTODEV_GITHUB_TOKEN;
        delete process.env.AUTODEV_GITHUB_REPOSITORY;
        delete process.env.GITHUB_REPOSITORY;
        setGithubActionsAdapterForTests(
            new GithubActionsAdapter({
                fetchFn: async () => {
                    fetchCalls++;
                    return Response.json({});
                }
            })
        );

        const result = await call("GET", GITHUB_WORKFLOWS_CONTROL_PATH, {
            actor: "viewer-a"
        });
        assert.equal(result.response.statusCode, 200);
        const githubView = result.body.data as Record<string, unknown>;
        assert.equal(githubView.runtimeFactsAvailable, false);
        assert.equal(githubView.runtimeStatus, "unavailable");
        assert.equal(githubView.repository, null);
        assert.match(String(githubView.runtimeMessage), /no repository is bound/u);
        assert.equal(fetchCalls, 0);
    } finally {
        setGithubActionsAdapterForTests(null);
        restoreEnvironment(saved);
    }
});

test("Control API /control/github treats a GitHub 403 as unavailable, not invalid", async () => {
    const saved = saveEnvironment();
    let workspaceDirectory: string | null = null;
    try {
        configure();
        workspaceDirectory = seedConsumerWorkspaceCatalog();
        delete process.env.AUTODEV_GITHUB_TOKEN;
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";
        setGithubActionsAdapterForTests(
            new GithubActionsAdapter({
                fetchFn: async () => Response.json({ message: "API rate limit exceeded" }, { status: 403 })
            })
        );

        const result = await call("GET", GITHUB_WORKFLOWS_CONTROL_PATH, {
            actor: "viewer-a"
        });
        assert.equal(result.response.statusCode, 200);
        const githubView = result.body.data as Record<string, unknown>;
        assert.equal(githubView.runtimeFactsAvailable, false);
        assert.equal(githubView.runtimeStatus, "unavailable");
        assert.match(String(githubView.runtimeMessage), /403 Forbidden/u);
    } finally {
        setGithubActionsAdapterForTests(null);
        restoreEnvironment(saved);
        if (workspaceDirectory) rmSync(workspaceDirectory, { recursive: true, force: true });
    }
});

test("Control API /control/github handles API failure without leaking token", async () => {
    const saved = saveEnvironment();
    const SECRET_TOKEN = "ghp_SUPER_SECRET_TOKEN_NEVER_LOG";
    let workspaceDirectory: string | null = null;
    try {
        configure();
        workspaceDirectory = seedConsumerWorkspaceCatalog();
        process.env.AUTODEV_GITHUB_TOKEN = SECRET_TOKEN;
        process.env.AUTODEV_GITHUB_REPOSITORY = "SimulatorLife/AutoDev";

        const mockFetch: typeof fetch = async () =>
            Response.json(
                {
                    message: `Invalid credentials token=${SECRET_TOKEN}`
                },
                { status: 401, headers: { "Content-Type": "application/json" } }
            );

        setGithubActionsAdapterForTests(new GithubActionsAdapter({ fetchFn: mockFetch }));

        const result = await call("GET", GITHUB_WORKFLOWS_CONTROL_PATH, {
            actor: "viewer-a"
        });
        assert.equal(result.response.statusCode, 200);
        const githubView = result.body.data as Record<string, unknown>;
        assert.equal(githubView.runtimeFactsAvailable, false);
        assert.equal(githubView.runtimeStatus, "invalid");
        assert.equal(githubView.stats, null);
        assert.equal(String(githubView.runtimeMessage).includes(SECRET_TOKEN), false);
        assert.ok(String(githubView.runtimeMessage).includes("[REDACTED]"));
    } finally {
        setGithubActionsAdapterForTests(null);
        restoreEnvironment(saved);
        if (workspaceDirectory) rmSync(workspaceDirectory, { recursive: true, force: true });
    }
});

test("update-runtime-concurrency applies the orchestrator limit with revision checking and persistence", async () => {
    const saved = saveEnvironment();
    try {
        configure();
        const manager = getDefaultConcurrencyManager();
        const initialStatus = manager.concurrencyStatus();

        // 1. Viewer is forbidden
        const viewerAttempt = await callIncurMutationOperation(CONCURRENCY_UPDATE_OPERATION_PATH, "PATCH", {
            actor: "viewer-a",
            body: { maxConcurrentThreadsPerSession: 8 }
        });
        assert.equal(viewerAttempt.response.statusCode, 403);
        assert.equal(viewerAttempt.body.error.code, "autodev_control_api_forbidden");

        // 2. Invalid body is rejected
        const invalidAttempt = await callIncurMutationOperation(CONCURRENCY_UPDATE_OPERATION_PATH, "PATCH", {
            actor: "operator-a",
            body: { maxConcurrentThreadsPerSession: -5 }
        });
        assert.equal(invalidAttempt.response.statusCode, 400);

        // 3. Operator mutates limit to 8
        const patched = await callIncurMutationOperation(CONCURRENCY_UPDATE_OPERATION_PATH, "PATCH", {
            actor: "operator-a",
            body: {
                maxConcurrentThreadsPerSession: 8,
                revision: initialStatus.revision
            }
        });
        assert.equal(patched.response.statusCode, 200);
        assert.equal(patched.body.schema, "autodev-control-concurrency-v2");
        assert.equal(patched.body.concurrency.effectivePerSessionLimit, 8);
        assert.equal(patched.body.concurrency.configSource, "stored_override");
        assert.equal(patched.body.concurrency.revision, initialStatus.revision + 1);
        // The write publishes the limit it is enforcing, so "the write was
        // accepted" and "the Runtime is enforcing this limit" are two claims.
        assert.equal(patched.body.reconciliation.status.convergence, "converged");
        assert.equal(patched.body.reconciliation.status.desiredGeneration, "limit:8");
        assert.equal(patched.body.reconciliation.status.observedGeneration, "limit:8");

        // 4. Stale revision is rejected with 409 Conflict
        const staleAttempt = await callIncurMutationOperation(CONCURRENCY_UPDATE_OPERATION_PATH, "PATCH", {
            actor: "operator-a",
            body: {
                maxConcurrentThreadsPerSession: 12,
                revision: initialStatus.revision
            }
        });
        assert.equal(staleAttempt.response.statusCode, 409);
        assert.equal(staleAttempt.body.error.code, "autodev_control_api_conflict");

        // 5. Operator mutates limit to null (Unlimited)
        const unlimited = await callIncurMutationOperation(CONCURRENCY_UPDATE_OPERATION_PATH, "PATCH", {
            actor: "operator-a",
            body: {
                maxConcurrentThreadsPerSession: null,
                revision: patched.body.concurrency.revision
            }
        });
        assert.equal(unlimited.response.statusCode, 200);
        assert.equal(unlimited.body.concurrency.effectivePerSessionLimit, null);
        assert.equal(unlimited.body.concurrency.configSource, "stored_override");

        // 6. Operator resets to config file
        const reset = await callIncurMutationOperation(CONCURRENCY_UPDATE_OPERATION_PATH, "PATCH", {
            actor: "operator-a",
            body: {
                resetToConfigFile: true,
                revision: unlimited.body.concurrency.revision
            }
        });
        assert.equal(reset.response.statusCode, 200);
        assert.notEqual(reset.body.concurrency.configSource, "stored_override");
        assert.equal(reset.body.concurrency.effectivePerSessionLimit, initialStatus.maxConcurrentThreadsPerSession);
    } finally {
        getDefaultConcurrencyManager().clearStoredLimit();
        restoreEnvironment(saved);
    }
});

test("queued provider role patches revalidate an unchanged model after reset clears its assignment", async () => {
    const saved = saveEnvironment();
    const priorState = ROUTING_POLICY.runtimeState();
    const { promise: firstPersist, resolve: releaseFirstPersist } = Promise.withResolvers<boolean>();
    const { promise: firstPersistStarted, resolve: signalFirstPersist } = Promise.withResolvers<void>();
    let persistCalls = 0;
    let firstCall: Promise<any> | null = null;
    let resetCall: Promise<any> | null = null;
    let staleRoleCall: Promise<any> | null = null;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            if (persistCalls === 1) {
                signalFirstPersist();
                return firstPersist;
            }
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        // This assignment is preserved when discovery is unavailable, but once
        // reset clears it the same model is no longer admissible as a new choice.
        ROUTING_POLICY.setProviderAssignment("claude", "subagent", {
            priority: 2,
            model: "retired-model"
        });

        firstCall = callProviderRoleOperation("antigravity-gemini", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model: null }
        });
        await firstPersistStarted;

        // Queue the reset first, then submit the old preserved model while the
        // assignment still exists in memory. Its value must be checked again only
        // after the reset's serialized turn clears that assignment.
        resetCall = callIncurMutationOperation(PROVIDERS_RESET_OPERATION_PATH, "POST", {
            actor: "operator-a",
            body: { confirm: true }
        });
        staleRoleCall = callProviderRoleOperation("claude", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model: "retired-model" }
        });

        releaseFirstPersist(true);
        const [firstResult, resetResult, staleRoleResult] = await Promise.all([firstCall, resetCall, staleRoleCall]);
        assert.equal(firstResult.response.statusCode, 200);
        assert.equal(resetResult.response.statusCode, 200);
        assert.equal(staleRoleResult.response.statusCode, 400);
        assert.equal(staleRoleResult.body.error.code, "autodev_control_api_bad_body");
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "subagent"), undefined);
    } finally {
        releaseFirstPersist(true);
        await Promise.all([firstCall, resetCall, staleRoleCall].filter(Boolean));
        ROUTING_POLICY.restoreRuntimeState(priorState);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("queued provider role patches recheck provider enablement after a disable commits", async () => {
    const saved = saveEnvironment();
    const priorState = ROUTING_POLICY.runtimeState();
    const { promise: firstPersist, resolve: releaseFirstPersist } = Promise.withResolvers<boolean>();
    const { promise: firstPersistStarted, resolve: signalFirstPersist } = Promise.withResolvers<void>();
    let persistCalls = 0;
    let firstCall: Promise<any> | null = null;
    let disableCall: Promise<any> | null = null;
    let roleCall: Promise<any> | null = null;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            persistCalls += 1;
            if (persistCalls === 1) {
                signalFirstPersist();
                return firstPersist;
            }
            return true;
        }
    } as unknown as RouterPersistence);
    try {
        configure();
        ROUTING_POLICY.setProviderEnabled("claude", true);

        firstCall = callProviderRoleOperation("antigravity-gemini", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model: null }
        });
        await firstPersistStarted;

        disableCall = callProviderRoutingOperation("claude", { enabled: false });
        // Let the disable request finish parsing and enter the held mutation queue
        // before submitting the role patch whose model only becomes invalid after
        // the disable commits.
        await new Promise<void>((_resolve) => setImmediate(_resolve));
        roleCall = callProviderRoleOperation("claude", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model: "sonnet" }
        });

        releaseFirstPersist(true);
        const [firstResult, disableResult, roleResult] = await Promise.all([firstCall, disableCall, roleCall]);
        assert.equal(firstResult.response.statusCode, 200);
        assert.equal(disableResult.response.statusCode, 200);
        assert.equal(roleResult.response.statusCode, 409);
        assert.equal(roleResult.body.error.code, "autodev_control_api_provider_disabled");
        assert.equal(ROUTING_POLICY.isProviderDisabled("claude"), true);
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "subagent"), undefined);
    } finally {
        releaseFirstPersist(true);
        await Promise.all([firstCall, disableCall, roleCall].filter(Boolean));
        ROUTING_POLICY.restoreRuntimeState(priorState);
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("a provider role accepts a model no catalog declares, and keeps the effort it carries", async () => {
    // A provider offers models that no catalog declares: the Claude account's own
    // model list is the provider's, and a catalog entry is metadata about a
    // model, not a gate on naming it. The role write was refused because the
    // effort it carried could not be checked against levels that no catalog
    // states, which left the Claude provider's orchestrator role with no model
    // the operator could choose.
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    const previousClaude = ROUTING_POLICY.assignmentFor("claude", "orchestrator") ?? null;
    const previousDiscovered = ROUTING_POLICY.discoveredModels()
        .filter((model) => model.provider === "claude")
        .map(({ id, displayName, routeability }) => ({
            id,
            displayName,
            routeability
        }));
    const uncataloguedModel = "claude-opus-4-5-20251101";
    const observed = [
        {
            id: uncataloguedModel,
            displayName: null,
            routeability: { status: "supported" as const }
        },
        {
            id: "claude-opus-5-5",
            displayName: null,
            routeability: { status: "supported" as const }
        },
        {
            id: "sonnet",
            displayName: null,
            routeability: { status: "supported" as const }
        },
        {
            id: "claude-sonnet-5-5",
            displayName: null,
            routeability: { status: "supported" as const }
        }
    ];
    try {
        configure();
        setControlApiProviderModelDiscoverySource(() => ({
            schema: "autodev-control-provider-model-discovery-v2",
            source: "runtime-provider-discovery",
            providers: [
                {
                    provider: "claude",
                    discovery: {
                        status: "observed",
                        source: "fixture provider listing",
                        observedAt: "2026-10-31T12:00:00.000Z",
                        lastAttemptAt: "2026-10-31T12:00:00.000Z",
                        models: observed
                    }
                }
            ]
        }));
        ROUTING_POLICY.setDiscoveredProviderModels("claude", observed);

        // The provider's own catalog states the levels of the models it owns.
        const catalogued = await callProviderRoleOperation("claude", "orchestrator", {
            actor: "operator-a",
            body: { priority: 1, model: "claude-opus-5-5", reasoningEffort: "medium" }
        });
        assert.equal(catalogued.response.statusCode, 200);
        assert.deepEqual(catalogued.body.supportedReasoningLevels, ["low", "medium", "high"]);

        // Claude's catalog names a family by its served alias, so a versioned id
        // of that family reads the alias's levels.
        const versioned = await callProviderRoleOperation("claude", "orchestrator", {
            actor: "operator-a",
            body: { priority: 1, model: "claude-sonnet-5-5", reasoningEffort: "high" }
        });
        assert.equal(versioned.response.statusCode, 200);
        assert.deepEqual(versioned.body.supportedReasoningLevels, ["low", "medium", "high"]);

        // A model no catalog declares has unobserved levels, so the effort it
        // carries is kept rather than refused.
        const accepted = await callProviderRoleOperation("claude", "orchestrator", {
            actor: "operator-a",
            body: {
                priority: 1,
                model: uncataloguedModel,
                reasoningEffort: "medium"
            }
        });
        assert.equal(accepted.response.statusCode, 200);
        assert.equal(accepted.body.model, uncataloguedModel);
        assert.equal(accepted.body.reasoningEffort, "medium");
        assert.equal("supportedReasoningLevels" in accepted.body, false);
        assert.equal(ROUTING_POLICY.assignmentFor("claude", "orchestrator")?.model, uncataloguedModel);

        // The guardrail still holds where the catalog states the levels.
        const refused = await callProviderRoleOperation("claude", "orchestrator", {
            actor: "operator-a",
            body: { priority: 1, model: "sonnet", reasoningEffort: "extreme" }
        });
        assert.equal(refused.response.statusCode, 400);
        assert.equal(refused.body.error.code, "autodev_control_api_bad_body");
        assert.equal(
            ROUTING_POLICY.assignmentFor("claude", "orchestrator")?.model,
            uncataloguedModel,
            "a refused effort must leave the assignment alone"
        );
    } finally {
        setControlApiProviderModelDiscoverySource(null);
        ROUTING_POLICY.setDiscoveredProviderModels("claude", previousDiscovered);
        if (previousClaude) ROUTING_POLICY.setProviderAssignment("claude", "orchestrator", previousClaude);
        else ROUTING_POLICY.clearProviderAssignment("claude", "orchestrator");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("a model with no effort control offers no level, and refuses one instead of saving a setting that cannot run", async () => {
    const saved = saveEnvironment();
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            return true;
        }
    } as unknown as RouterPersistence);
    const previous = ROUTING_POLICY.assignmentFor("lattice", "subagent") ?? null;
    const model = "gemma-4-12b";
    try {
        configure();
        // The role already holds the model, so the two requests differ only in their effort.
        ROUTING_POLICY.setProviderAssignment("lattice", "subagent", { priority: 2, model });
        const accepted = await callProviderRoleOperation("lattice", "subagent", {
            actor: "operator-a",
            body: { priority: 1, model, reasoningEffort: null }
        });
        assert.equal(accepted.response.statusCode, 200);
        assert.deepEqual(accepted.body.supportedReasoningLevels, []);
        assert.equal(accepted.body.effectiveReasoningEffort, null);
        const assigned = ROUTING_POLICY.assignmentFor("lattice", "subagent");
        assert.equal(assigned?.priority, 1);

        const refused = await callProviderRoleOperation("lattice", "subagent", {
            actor: "operator-a",
            body: { priority: 3, model, reasoningEffort: "none" }
        });
        assert.equal(refused.response.statusCode, 400);
        assert.equal(refused.body.error.code, "autodev_control_api_bad_body");
        assert.deepEqual(ROUTING_POLICY.assignmentFor("lattice", "subagent"), assigned);
    } finally {
        if (previous) ROUTING_POLICY.setProviderAssignment("lattice", "subagent", previous);
        else ROUTING_POLICY.clearProviderAssignment("lattice", "subagent");
        setDefaultPersistenceManager(originalPersistence);
        restoreEnvironment(saved);
    }
});

test("an Agent the router disabled without a recorded change reads as pending drift, not converged", async () => {
    const saved = saveEnvironment();
    const priorState = ROUTING_POLICY.runtimeState();
    try {
        configure();
        assert.equal(ROUTING_POLICY.setAgentEnabled("orchestrator", false), true);
        const detail = await callAgentDetail("orchestrator", { actor: "viewer-a" });
        assert.equal(detail.response.statusCode, 200);
        assert.equal(detail.body.convergence, "pending");
    } finally {
        ROUTING_POLICY.restoreRuntimeState(priorState);
        restoreEnvironment(saved);
    }
});
