import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_RESET_OPERATION_NAME,
    controlApiProviderCheckResponseSchema,
    controlApiProviderHostPatchResponseSchema,
    controlApiProviderLimitsPatchResponseSchema,
    controlApiProviderRolePatchResponseSchema,
    controlApiProvidersResetResponseSchema
} from "@simulatorlife/autodev-core";
import { Parser, z } from "incur";

import { historyForResource } from "../src/control-api/operation-audit.ts";
import { didHandleAutoDevelopmentOperationsRequest } from "../src/control-api/operations.ts";
import { modelApiView, readControlApiProviderCatalogSnapshot } from "../src/control-api/provider-catalog.ts";
import {
    createProviderRoutingRpcHandler,
    providerControlOperationAuditResource,
    setControlApiProviderCheckSource,
    updateProviderLimits
} from "../src/control-api/provider-routing-mutations.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { type RouterPersistence, setDefaultPersistenceManager } from "../src/router/persistence/index.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import {
    PROVIDER_LIMITS_UPDATE_RPC_METHOD,
    providerLimitsUpdateRpcSchema,
    ProviderRoutingMutationError,
    type ProviderRoutingUpdateSettings
} from "../src/shared/provider-routing-contract.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { XacpxOrchestrationError } from "../src/xacpx/orchestration-client.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { installControlApiCredential, responseBody, responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "provider-reconciliation-secret-token-0123456789abcdef";
const OPERATOR_ACTOR = "provider-operator";
const VIEWER_ACTOR = "provider-viewer";
const PROVIDER = "claude";
const PROVIDER_ROUTING_OPERATION_NAME = "update-provider-routing";

test("Incur CLI parser coerces numeric literals inside mixed unions", () => {
    const options = z.object({ priority: z.union([z.literal(1), z.literal(2), z.literal("auto")]) });

    assert.deepEqual(Parser.parse(["--priority", "1"], { options }).options, { priority: 1 });
    assert.deepEqual(Parser.parse(["--priority", "auto"], { options }).options, { priority: "auto" });
    assert.throws(() => Parser.parse(["--priority", "3"], { options }), { name: "Incur.ValidationError" });
});

test("Incur CLI parser treats literal true as a valueless boolean flag", () => {
    const options = z.object({ confirm: z.literal(true) });

    assert.deepEqual(Parser.parse(["--confirm"], { options }).options, { confirm: true });
});

interface ProviderReconciliation {
    readonly status: {
        readonly convergence: string;
        readonly desiredGeneration: string | null;
        readonly observedGeneration: string | null;
        readonly lastApplyAt: string | null;
        readonly lastObservationAt: string | null;
        readonly lastError: string | null;
    };
    readonly history: readonly {
        readonly action: string;
        readonly resource: string;
        readonly outcome: string;
    }[];
}

interface ProviderRecord {
    readonly id: string;
    readonly reconciliation: ProviderReconciliation;
}

function request(method: string, url: string, body?: Record<string, unknown> | string, actor: string = OPERATOR_ACTOR): IncomingMessage {
    const headers: Record<string, string> = {
        host: "127.0.0.1",
        authorization: `Bearer ${SERVICE_TOKEN}`,
        "x-autodev-actor": actor
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    const serializedBody = typeof body === "string" ? body : body === undefined ? null : JSON.stringify(body);
    return Object.assign(Readable.from(serializedBody === null ? [] : [serializedBody]), {
        method,
        url,
        headers
    }) as IncomingMessage;
}

async function harness(): Promise<{
    readonly restore: () => Promise<void>;
    readonly call: (
        method: string,
        pathname: string,
        body?: Record<string, unknown> | string,
        actor?: string
    ) => Promise<{ status: number; body: Record<string, unknown> | null }>;
}> {
    const directory =
        process.platform === "win32"
            ? mkdtempSync(path.join(tmpdir(), "provider-reconcile-"))
            : createShortTemporaryDirectory("provider-reconcile-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath =
        process.platform === "win32"
            ? String.raw`\\.\pipe\autodev-provider-reconcile-` + process.pid + "-" + randomUUID()
            : path.join(directory, "xacpx.sock");
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: directory,
        CODEX_HOME: path.join(directory, ".codex"),
        AUTODEV_XACPX_COORDINATOR_JOURNAL_DIR: undefined
    };
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        env: environment,
        manager: new XacpxSessionManager(),
        readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
        updateProviderLimits
    });
    const previousSocket = process.env.XACPX_ORCHESTRATION_SOCKET;
    process.env.XACPX_ORCHESTRATION_SOCKET = socketPath;
    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: OPERATOR_ACTOR, viewers: VIEWER_ACTOR });

    // The provider's routing state is persisted to the router's state file. The
    // test exercises what the runtime reports, not where it stores it, so the
    // persistence is replaced with a manager that reports success: the mutation
    // then lands in the live routing policy exactly as it does in production.
    const originalPersistence = setDefaultPersistenceManager({ persistNow: () => Promise.resolve(true) } as unknown as RouterPersistence);

    const restoreEnvironment = (name: string, previous: string | undefined): void => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
    };

    return {
        restore: async () => {
            await orchestration.close();
            rmSync(directory, { recursive: true, force: true });
            restoreEnvironment("XACPX_ORCHESTRATION_SOCKET", previousSocket);
            setDefaultPersistenceManager(originalPersistence);
            restoreCredential();
        },
        call: async (method, pathname, body, actor) => {
            const response = responseRecorder();
            await didHandleControlApiRequest(request(method, pathname, body, actor), response, pathname, { repositoryRoot: REPOSITORY_ROOT });
            let parsed: Record<string, unknown> | null = null;
            if (response.body) {
                try {
                    parsed = JSON.parse(response.body) as Record<string, unknown>;
                } catch {
                    parsed = null;
                }
            }
            return { status: response.statusCode, body: parsed };
        }
    };
}

async function readProvider(
    call: (
        method: string,
        pathname: string
    ) => Promise<{
        body: Record<string, unknown> | null;
    }>
): Promise<ProviderRecord> {
    const read = await call("GET", PROVIDERS_PATH);
    const data = read.body?.data as { providers?: ProviderRecord[] } | undefined;
    const providers = data?.providers;
    const provider = providers?.find((entry) => entry.id === PROVIDER);
    assert.ok(provider, `the providers read must carry ${PROVIDER}`);
    return provider;
}

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PROVIDERS_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`;
const PROVIDER_INVENTORY = {
    observedAt: "2026-12-11T00:00:00.000Z",
    role: "orchestrator",
    scope: "orchestrator" as const,
    roleEnabled: true,
    selection: null,
    providers: []
};

function providerOperationCli(
    events: string[],
    options: {
        readonly persistNow?: () => Promise<boolean>;
        readonly updateWorker?: () => void | Promise<void>;
    } = {}
) {
    if (options.persistNow) {
        const original = setDefaultPersistenceManager({ persistNow: options.persistNow } as unknown as RouterPersistence);
        // The caller owns restoring the manager returned by this function.
        return {
            cli: createProviderOperationCli(events, options.updateWorker),
            restorePersistence: () => setDefaultPersistenceManager(original)
        };
    }
    return {
        cli: createProviderOperationCli(events, options.updateWorker),
        restorePersistence: () => undefined
    };
}

function createProviderOperationCli(events: string[], updateWorker?: () => void | Promise<void>) {
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "provider-routing-parity"
    };
    return createAutoDevelopmentCli({
        environment,
        operatorActor: OPERATOR_ACTOR,
        request: async (_socketPath, method, parameters) => {
            if (method === "coordinator.register_external") return null;
            const { coordinatorSession, operatorActor, provider, ...update } = parameters;
            assert.equal(coordinatorSession, "provider-routing-parity");
            assert.equal(operatorActor, OPERATOR_ACTOR);
            if (method === PROVIDER_LIMITS_UPDATE_RPC_METHOD) {
                return updateProviderLimits(providerLimitsUpdateRpcSchema.parse(parameters).limits, OPERATOR_ACTOR);
            }
            assert.equal(method, "provider.update");
            assert.equal(typeof provider, "string");
            const handleProviderRoutingUpdate = createProviderRoutingRpcHandler(async () => {
                events.push("worker.update");
                await updateWorker?.();
                return PROVIDER_INVENTORY;
            });
            try {
                return await handleProviderRoutingUpdate({
                    provider: String(provider),
                    update: update as ProviderRoutingUpdateSettings,
                    inventoryRole: "subagent",
                    operatorActor: OPERATOR_ACTOR
                });
            } catch (error) {
                if (error instanceof ProviderRoutingMutationError) throw new XacpxOrchestrationError(error.code, error.message);
                throw error;
            }
        }
    });
}

async function runOperationGateway(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    operation: string,
    body: Record<string, unknown> | string,
    role: "viewer" | "operator" = "operator",
    method = "POST"
): Promise<{ readonly status: number; readonly body: Record<string, unknown> | null }> {
    const actor = role === "operator" ? OPERATOR_ACTOR : VIEWER_ACTOR;
    const pathname = `${CONTROL_API_OPERATIONS_PATH}/${operation}`;
    const incoming = request(method, pathname, body, actor);
    const response = responseRecorder();
    const handled = await didHandleAutoDevelopmentOperationsRequest(
        incoming,
        response,
        pathname,
        { actor, role },
        { cli, fetch: (forwarded) => cli.fetch(forwarded) }
    );
    assert.equal(handled, true);
    return {
        status: response.statusCode,
        body: responseBody(response) as Record<string, unknown> | null
    };
}

async function runProviderOperationGateway(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    body: Record<string, unknown> | string,
    role: "viewer" | "operator" = "operator"
) {
    return runOperationGateway(cli, PROVIDER_ROUTING_OPERATION_NAME, body, role, "PATCH");
}

async function callOperationMcp(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    operation: string,
    input: Record<string, unknown>
): Promise<unknown> {
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: operation, arguments: input }
            })
        })
    );
    assert.equal(response.status, 200);
    const payload = (await response.json()) as {
        readonly result?: {
            readonly structuredContent?: unknown;
            readonly content?: readonly { readonly type?: string; readonly text?: string }[];
        };
    };
    const structured = payload.result?.structuredContent;
    if (typeof structured === "object" && structured !== null) return structured;
    const textContent = payload.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(textContent, "MCP returns the operation result");
    return JSON.parse(textContent);
}

async function callOperationCli(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    operation: string,
    arguments_: readonly string[]
): Promise<unknown> {
    const output: string[] = [];
    let exitCode: number | null = 0;
    await cli.serve([operation, ...arguments_, "--json"], {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            output.push(chunk);
        }
    });
    assert.equal(exitCode, 0, output.join(""));
    const envelope = JSON.parse(output.join("")) as { readonly ok?: boolean; readonly data?: unknown };
    return envelope.ok === true ? envelope.data : envelope;
}

async function callProviderOperationMcp(cli: ReturnType<typeof createAutoDevelopmentCli>, input: Record<string, unknown>): Promise<unknown> {
    return callOperationMcp(cli, PROVIDER_ROUTING_OPERATION_NAME, input);
}

async function callProviderOperationCli(cli: ReturnType<typeof createAutoDevelopmentCli>): Promise<unknown> {
    return callOperationCli(cli, PROVIDER_ROUTING_OPERATION_NAME, ["--provider", PROVIDER, "--scope", "subagent", "--priority", "1"]);
}

function comparableProviderRoleResult(value: unknown): unknown {
    const result = controlApiProviderRolePatchResponseSchema.parse(value);
    return {
        schema: result.schema,
        provider: result.provider,
        role: result.role,
        priority: result.priority,
        model: result.model,
        reasoningEffort: result.reasoningEffort,
        effectiveReasoningEffort: result.effectiveReasoningEffort,
        reasoningEffortInForce: result.reasoningEffortInForce,
        supportedReasoningLevels: result.supportedReasoningLevels,
        previous: result.previous,
        actor: result.actor,
        reconciliation: {
            status: {
                convergence: result.reconciliation.status.convergence,
                desiredGeneration: result.reconciliation.status.desiredGeneration,
                observedGeneration: result.reconciliation.status.observedGeneration,
                lastError: result.reconciliation.status.lastError
            }
        }
    };
}

test("the providers read carries each provider's own reconciliation view", async () => {
    const h = await harness();
    try {
        const read = await h.call("GET", PROVIDERS_PATH);
        assert.equal(read.status, 200);
        const data = read.body?.data as { schema?: string; providers?: ProviderRecord[] } | undefined;
        assert.equal(data?.schema, "autodev-control-providers-v5");
        const providers = data?.providers ?? [];
        assert.ok(providers.length > 0);
        for (const provider of providers) {
            const status = provider.reconciliation.status;
            // Nobody has written to this provider, but the router serves its routing
            // policy live, so the configuration it serves is observed on this read.
            // There is no apply to date.
            assert.equal(status.convergence, "converged");
            assert.equal(status.observedGeneration, status.desiredGeneration);
            assert.equal(typeof status.lastObservationAt, "string");
            assert.equal(status.lastApplyAt, null);
            // The desired generation is the identity of the provider's configured
            // routing state, so it is present even before anything is applied.
            assert.match(String(status.desiredGeneration), /^[0-9a-f]{64}$/u);
            assert.deepEqual(provider.reconciliation.history, []);
        }
    } finally {
        await h.restore();
    }
});

test("provider control operations execute the same contracts through CLI, MCP, and HTTP", async () => {
    const originalState = ROUTING_POLICY.runtimeState();
    const modelApiProvider = ROUTING_POLICY.providerIds().find((provider) => ROUTING_POLICY.modelApiFor(provider) !== null);
    assert.ok(modelApiProvider, "the provider registry includes a model-API provider");
    const availableHosts = modelApiView(modelApiProvider)?.hosts ?? [];
    assert.ok(availableHosts.length > 0, "the model-API provider has a registered host");

    ROUTING_POLICY.setModelApiHost(modelApiProvider, null);
    ROUTING_POLICY.setProviderLimits(PROVIDER, { perSession: 2, acrossSessions: 4 });
    const baseline = ROUTING_POLICY.runtimeState();
    const events: string[] = [];
    const operation = providerOperationCli(events, { persistNow: async () => true });
    const cli = operation.cli;
    const checkResponse = {
        schema: "autodev-control-provider-check-v1",
        provider: PROVIDER,
        check: {
            at: "2026-12-12T00:00:00.000Z",
            ok: true,
            failureClass: null,
            detail: "Provider probe succeeded."
        },
        health: null
    } as const;
    let checkCalls = 0;
    setControlApiProviderCheckSource(async (provider) => {
        assert.equal(provider, PROVIDER);
        checkCalls += 1;
        return checkResponse;
    });

    const compareReconciliation = (value: {
        readonly status: {
            readonly convergence: string;
            readonly desiredGeneration: string | null;
            readonly observedGeneration: string | null;
            readonly lastError: string | null;
        };
    }) => ({
        status: {
            convergence: value.status.convergence,
            desiredGeneration: value.status.desiredGeneration,
            observedGeneration: value.status.observedGeneration,
            lastError: value.status.lastError
        }
    });

    const compareBySurface = async <T>(
        name: string,
        input: Record<string, unknown>,
        cliArguments: readonly string[],
        parse: (value: unknown) => T,
        project: (value: T) => unknown,
        method: "POST" | "PATCH" = "POST"
    ): Promise<void> => {
        const results: T[] = [];
        const surfaces: readonly (() => Promise<unknown>)[] = [
            () => callOperationCli(cli, name, cliArguments),
            () => callOperationMcp(cli, name, input),
            async () => {
                const response = await runOperationGateway(cli, name, input, "operator", method);
                assert.equal(response.status, 200);
                return response.body?.data ?? response.body;
            }
        ];
        for (const invoke of surfaces) {
            ROUTING_POLICY.restoreRuntimeState(baseline);
            results.push(parse(await invoke()));
        }
        assert.deepEqual(project(results[1]!), project(results[0]!), name + " MCP uses the CLI contract");
        assert.deepEqual(project(results[2]!), project(results[0]!), name + " HTTP uses the CLI contract");
    };

    try {
        await compareBySurface(
            CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME,
            { provider: PROVIDER },
            ["--provider", PROVIDER],
            (value) => controlApiProviderCheckResponseSchema.parse(value),
            (value) => value
        );

        await compareBySurface(
            CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
            { provider: PROVIDER, perSession: 3, acrossSessions: 8 },
            ["--provider", PROVIDER, "--per-session", "3", "--across-sessions", "8"],
            (value) => controlApiProviderLimitsPatchResponseSchema.parse(value),
            (value) => ({
                schema: value.schema,
                provider: value.provider,
                agentLimits: value.agentLimits,
                previous: value.previous,
                actor: value.actor,
                reconciliation: compareReconciliation(value.reconciliation)
            }),
            "PATCH"
        );

        const host = availableHosts[0]!.id;
        await compareBySurface(
            CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
            { provider: modelApiProvider, host },
            ["--provider", modelApiProvider, "--host", host],
            (value) => controlApiProviderHostPatchResponseSchema.parse(value),
            (value) => ({
                schema: value.schema,
                provider: value.provider,
                modelApi: value.modelApi,
                previous: value.previous,
                actor: value.actor,
                reconciliation: compareReconciliation(value.reconciliation)
            }),
            "PATCH"
        );

        await compareBySurface(
            CONTROL_API_PROVIDERS_RESET_OPERATION_NAME,
            { confirm: true },
            ["--confirm"],
            (value) => controlApiProvidersResetResponseSchema.parse(value),
            (value) => ({
                schema: value.schema,
                actor: value.actor,
                cleared: value.cleared,
                reconciliation: compareReconciliation(value.reconciliation)
            })
        );

        assert.equal(checkCalls, 3, "every interface uses the same registered live provider probe");
    } finally {
        setControlApiProviderCheckSource(null);
        ROUTING_POLICY.restoreRuntimeState(originalState);
        operation.restorePersistence();
    }
});

test("a new worker answers provider reads while the worker it replaced still holds its journals", async (t) => {
    const directory = createShortTemporaryDirectory("provider-cutover-", DAEMON_SOCKET_RESERVED_BYTES);
    const restoreCredential = installControlApiCredential({ token: SERVICE_TOKEN, operators: OPERATOR_ACTOR, viewers: VIEWER_ACTOR });
    const names = ["XACPX_ORCHESTRATION_SOCKET", "AUTODEV_ROUTER_WORKER_GENERATION"] as const;
    const previous = names.map((name) => [name, process.env[name]] as const);
    const workers: Array<Awaited<ReturnType<typeof startXacpxOrchestrationIpcServer>>> = [];
    t.after(async () => {
        for (const [name, value] of previous) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        restoreCredential();
        await Promise.all(workers.map((worker) => worker.close()));
        rmSync(directory, { recursive: true, force: true });
    });
    const readFromWorker = async (generation: string): Promise<number> => {
        const socketPath =
            process.platform === "win32"
                ? String.raw`\\.\pipe\autodev-provider-cutover-` + generation + "-" + randomUUID()
                : path.join(directory, `${generation}.sock`);
        workers.push(
            await startXacpxOrchestrationIpcServer({
                socketPath,
                repositoryRoot: REPOSITORY_ROOT,
                env: { ...process.env, HOME: directory, CODEX_HOME: path.join(directory, ".codex") },
                coordinatorJournalDirectory: path.join(directory, "journals"),
                manager: new XacpxSessionManager(),
                readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot
            })
        );
        process.env.XACPX_ORCHESTRATION_SOCKET = socketPath;
        process.env.AUTODEV_ROUTER_WORKER_GENERATION = generation;
        const response = responseRecorder();
        await didHandleControlApiRequest(request("GET", PROVIDERS_PATH), response, PROVIDERS_PATH, { repositoryRoot: REPOSITORY_ROOT });
        return response.statusCode;
    };
    assert.equal(await readFromWorker("generation-a"), 200);
    assert.equal(await readFromWorker("generation-b"), 200, "the first worker is still running");
});

test("an applied provider write is observed on the next read", async () => {
    const h = await harness();
    try {
        const before = await readProvider(h.call);
        const applied = await h.call("PATCH", `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME}`, {
            provider: PROVIDER,
            perSession: 3,
            acrossSessions: 8
        });
        assert.equal(applied.status, 200);

        const after = await readProvider(h.call);
        const status = after.reconciliation.status;
        // The provider's configuration changed, so its desired generation changed
        // with it: the generation identifies the configuration, not the provider.
        assert.notEqual(status.desiredGeneration, before.reconciliation.status.desiredGeneration);
        // The router serves the live routing policy, so the configuration it
        // serves is the one the runtime holds: the two generations agree.
        assert.equal(status.convergence, "converged");
        assert.equal(status.observedGeneration, status.desiredGeneration);
        assert.ok(status.lastApplyAt);
        assert.equal(status.lastError, null);
        assert.equal(after.reconciliation.history.length, before.reconciliation.history.length + 1);
        assert.equal(after.reconciliation.history[0]?.action, "patch_provider_limits");
        assert.equal(
            after.reconciliation.history[0]?.resource,
            providerControlOperationAuditResource(CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME, PROVIDER)
        );
    } finally {
        await h.restore();
        ROUTING_POLICY.clearProviderLimits(PROVIDER);
    }
});

test("update-provider-routing returns one provider-role mutation across CLI, MCP and Control API HTTP", async () => {
    const initialState = ROUTING_POLICY.runtimeState();
    ROUTING_POLICY.updateProviderSettings(PROVIDER, { enabled: true });
    const baseline = ROUTING_POLICY.runtimeState();
    const events: string[] = [];
    const operation = providerOperationCli(events, {
        persistNow: async () => {
            events.push("persist");
            return true;
        }
    });
    const cli = operation.cli;
    const input = { provider: PROVIDER, scope: "subagent", priority: 1 as const };
    const roleResource = `/control/providers/${PROVIDER}/roles/subagent`;
    const historyBefore = historyForResource(roleResource).length;

    try {
        ROUTING_POLICY.restoreRuntimeState(baseline);
        events.length = 0;
        const cliData = await callProviderOperationCli(cli);
        assert.deepEqual(events.slice(-2), ["persist", "worker.update"]);

        ROUTING_POLICY.restoreRuntimeState(baseline);
        events.length = 0;
        const mcpData = await callProviderOperationMcp(cli, input);
        assert.deepEqual(events.slice(-2), ["persist", "worker.update"]);

        ROUTING_POLICY.restoreRuntimeState(baseline);
        events.length = 0;
        const http = await runProviderOperationGateway(cli, input);
        assert.equal(http.status, 200);
        assert.deepEqual(events.slice(-2), ["persist", "worker.update"]);
        const httpData = http.body?.data ?? http.body;

        const expected = comparableProviderRoleResult(cliData);
        assert.deepEqual(comparableProviderRoleResult(mcpData), expected, "MCP executes the same role mutation");
        assert.deepEqual(comparableProviderRoleResult(httpData), expected, "Control API HTTP executes the same role mutation");
        const historyAfter = historyForResource(roleResource);
        assert.equal(historyAfter.length, historyBefore + 3);
        const [audit] = historyAfter;
        assert.equal(audit?.action, "patch_provider_role");
        assert.equal(audit?.actor, OPERATOR_ACTOR);
        assert.equal(audit?.outcome, "ok");
    } finally {
        ROUTING_POLICY.restoreRuntimeState(initialState);
        operation.restorePersistence();
    }
});

test("provider operation admission preserves authorization, body bounds, statuses, rollback and post-commit routing", async () => {
    const initialState = ROUTING_POLICY.runtimeState();
    ROUTING_POLICY.updateProviderSettings(PROVIDER, { enabled: true });
    const baseline = ROUTING_POLICY.runtimeState();
    const events: string[] = [];
    let isFailPersistence = false;
    let isFailWorker = false;
    const operation = providerOperationCli(events, {
        persistNow: async () => {
            events.push("persist");
            if (isFailPersistence) throw new Error("persistence fixture failure");
            return true;
        },
        updateWorker: () => {
            if (isFailWorker) throw new Error("worker fixture failure");
        }
    });
    const cli = operation.cli;
    const roleUpdate = { provider: PROVIDER, scope: "subagent", priority: 1 };

    try {
        const denied = await runProviderOperationGateway(cli, roleUpdate, "viewer");
        assert.equal(denied.status, 403);
        assert.deepEqual(events, [], "a viewer mutation is rejected before reaching Incur");

        const beforeInvalid = ROUTING_POLICY.runtimeState();
        const invalid = await runProviderOperationGateway(cli, { ...roleUpdate, unexpected: true });
        assert.equal(invalid.status, 400);
        assert.deepEqual(ROUTING_POLICY.runtimeState(), beforeInvalid);
        assert.deepEqual(events, []);

        const oversizedBody = JSON.stringify({ provider: PROVIDER, enabled: true, padding: "x".repeat(66_000) });
        const oversized = await runProviderOperationGateway(cli, oversizedBody);
        assert.equal(oversized.status, 413);
        assert.equal((oversized.body?.error as { code?: string } | undefined)?.code, "autodev_control_api_payload_too_large");
        assert.deepEqual(events, []);

        events.length = 0;
        const unknownProvider = await runProviderOperationGateway(cli, { ...roleUpdate, provider: "not-a-provider" });
        assert.equal(unknownProvider.status, 404);
        assert.deepEqual(events, []);

        ROUTING_POLICY.updateProviderSettings(PROVIDER, { enabled: false });
        events.length = 0;
        const disabled = await runProviderOperationGateway(cli, roleUpdate);
        assert.equal(disabled.status, 409);
        assert.deepEqual(events, []);

        ROUTING_POLICY.restoreRuntimeState(baseline);
        const beforePersistenceFailure = ROUTING_POLICY.runtimeState();
        isFailPersistence = true;
        events.length = 0;
        const persistenceHistoryBefore = historyForResource(`/control/providers/${PROVIDER}/roles/subagent`).length;
        const persistenceFailure = await runProviderOperationGateway(cli, roleUpdate);
        assert.equal(persistenceFailure.status, 500);
        assert.deepEqual(ROUTING_POLICY.runtimeState(), beforePersistenceFailure);
        assert.deepEqual(events, ["persist"]);
        const persistenceHistory = historyForResource(`/control/providers/${PROVIDER}/roles/subagent`);
        assert.equal(persistenceHistory.length, persistenceHistoryBefore + 1);
        const [failedPersistenceAudit] = persistenceHistory;
        assert.equal(failedPersistenceAudit?.actor, OPERATOR_ACTOR);
        assert.equal(failedPersistenceAudit?.outcome, "error");
        assert.equal(failedPersistenceAudit?.reason, "persistence_failed");

        isFailPersistence = false;
        isFailWorker = true;
        ROUTING_POLICY.restoreRuntimeState(baseline);
        events.length = 0;
        const workerHistoryBefore = historyForResource(`/control/providers/${PROVIDER}/roles/subagent`).length;
        const workerFailure = await runProviderOperationGateway(cli, roleUpdate);
        assert.equal(workerFailure.status, 503);
        assert.deepEqual(events, ["persist", "worker.update"]);
        assert.notDeepEqual(ROUTING_POLICY.runtimeState(), baseline, "the main Runtime commit survives a later worker update failure");
        const workerHistory = historyForResource(`/control/providers/${PROVIDER}/roles/subagent`);
        assert.equal(workerHistory.length, workerHistoryBefore + 1);
        const [failedWorkerAudit] = workerHistory;
        assert.equal(failedWorkerAudit?.actor, OPERATOR_ACTOR);
        assert.equal(failedWorkerAudit?.outcome, "error");
        assert.equal(failedWorkerAudit?.reason, "live_routing_update_failed");
    } finally {
        ROUTING_POLICY.restoreRuntimeState(initialState);
        operation.restorePersistence();
    }
});

test("provider updates revalidate queued mutations after the prior commit", async () => {
    const initialState = ROUTING_POLICY.runtimeState();
    ROUTING_POLICY.updateProviderSettings(PROVIDER, { enabled: true });
    const events: string[] = [];
    const persistStarted = Promise.withResolvers<void>();
    const pendingPersist = Promise.withResolvers<void>();
    let persistCount = 0;
    const originalPersistence = setDefaultPersistenceManager({
        async persistNow() {
            events.push("persist");
            if (persistCount++ === 0) {
                persistStarted.resolve();
                await pendingPersist;
            }
            return true;
        }
    } as unknown as RouterPersistence);

    let disable: Promise<unknown> | undefined;
    let roleChange: Promise<unknown> | undefined;
    try {
        const applyDisable = createProviderRoutingRpcHandler(async () => {
            events.push("worker.disable");
            return true;
        });
        const applyRole = createProviderRoutingRpcHandler(async () => {
            events.push("worker.role");
            return true;
        });
        disable = applyDisable({
            provider: PROVIDER,
            update: { enabled: false },
            inventoryRole: "subagent",
            operatorActor: OPERATOR_ACTOR
        });
        await persistStarted;
        roleChange = applyRole({
            provider: PROVIDER,
            update: { scope: "subagent", priority: 1 },
            inventoryRole: "subagent",
            operatorActor: OPERATOR_ACTOR
        });
        pendingPersist.resolve();

        await disable;
        await assert.rejects(roleChange, (error: unknown) => {
            assert.ok(error instanceof ProviderRoutingMutationError);
            assert.equal(error.code, "autodev_control_api_provider_disabled");
            return true;
        });
        assert.equal(ROUTING_POLICY.isProviderDisabled(PROVIDER), true);
        assert.deepEqual(events, ["persist", "worker.disable"]);
    } finally {
        pendingPersist.resolve();
        await Promise.allSettled([disable, roleChange].filter((result): result is Promise<unknown> => result !== undefined));
        ROUTING_POLICY.restoreRuntimeState(initialState);
        setDefaultPersistenceManager(originalPersistence);
    }
});
