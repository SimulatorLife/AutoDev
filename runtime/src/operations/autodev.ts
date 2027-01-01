import { homedir } from "node:os";
import path from "node:path";

import {
    chatgptTunnelMutationSchema,
    chatgptTunnelStatusSchema,
    CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME,
    CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
    CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME,
    CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME,
    CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_RESET_OPERATION_NAME,
    CONTROL_API_ROUTING_OPERATION_NAME,
    controlApiConcurrencyUpdateOptionsSchema,
    controlApiConcurrencyUpdateResponseSchema,
    controlApiModelEnablementUpdateOptionsSchema,
    controlApiModelPatchResponseSchema,
    controlApiModelsResponseSchema,
    controlApiProviderCheckOptionsSchema,
    controlApiProviderCheckResponseSchema,
    controlApiProviderHostPatchResponseSchema,
    controlApiProviderHostUpdateOptionsSchema,
    controlApiProviderLimitsPatchResponseSchema,
    controlApiProviderLimitsUpdateOptionsSchema,
    controlApiProviderModelsResponseSchema,
    controlApiProviderRoutingUpdateResponseSchema,
    controlApiProvidersResetRequestSchema,
    controlApiProvidersResetResponseSchema,
    controlApiProvidersResponseSchema,
    controlApiProviderVersionsResponseSchema,
    controlApiRoutingResponseSchema,
    controlApiRuntimeResponseSchema,
    providerRolePrioritySchema,
    providerRoleSchema,
    sessionDiagnosticsReportSchema
} from "@simulatorlife/autodev-core";
import { EvaluationRepository } from "@simulatorlife/autodev-data";
import { runCommand } from "@simulatorlife/autodev-data/subprocess";
import {
    chatgptTunnelStatus,
    type CommandsServiceTaskAdapter,
    createCommandsServiceTaskAdapter,
    dependencyEnvironment
} from "@simulatorlife/autodev-runtime/platform";
import { Cli, z } from "incur";

import {
    CONCURRENCY_UPDATE_AUDIT_ACTION,
    CONCURRENCY_UPDATE_AUDIT_RESOURCE,
    ConcurrencyMutationError,
    updateRuntimeConcurrency
} from "../control-api/concurrency-mutations.ts";
import { MODEL_ENABLEMENT_AUDIT_ACTION, MODEL_ENABLEMENT_AUDIT_RESOURCE, modelResource } from "../control-api/model-catalog.ts";
import { ModelEnablementMutationError, updateModelEnablement } from "../control-api/model-mutations.ts";
import {
    PROVIDER_CONTROL_AUDIT_ACTIONS,
    providerControlOperationAuditResource,
    resetProviderSettings,
    runProviderCheck,
    updateProviderHost
} from "../control-api/provider-routing-mutations.ts";
import type { ChatgptBrowserTabDriver } from "../mcp/chatgpt-browser-turns.ts";
import type { discoverMcpServerTools } from "../mcp/tool-inventory.ts";
import { createAutoDevelopmentPlaytestingOperations } from "../playtesting/mcp-main.ts";
import { PROVIDER_CONTROL_CATALOG_RPC_METHOD, providerControlCatalogRpcResponseSchema } from "../shared/provider-catalog-rpc.ts";
import { PROVIDER_LIMITS_UPDATE_RPC_METHOD, ProviderRoutingMutationError, providerRoutingUpdateSchema } from "../shared/provider-routing-contract.ts";
import { PROVIDER_ROUTING_VIEW_RPC_METHOD, RUNTIME_STATUS_RPC_METHOD } from "../shared/router-view-rpc.ts";
import type { ScopedCoordinatorTaskLookup } from "../shared/scoped-task-evidence.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { requestXacpxOrchestration, XacpxOrchestrationError } from "../xacpx/orchestration-client.ts";
import { registerCatalogOperations } from "./autodev-catalogs.ts";
import { registerChatgptAndAdmissionOperations } from "./autodev-chatgpt.ts";
import {
    AutoDevelopmentDiagnosticsError,
    type AutoDevelopmentDiagnosticsOptions,
    readAutoDevelopmentDiagnostics,
    resolveAutoDevelopmentCodexHome
} from "./autodev-diagnostics.ts";
import {
    type AutoDevelopmentMcpScope,
    doesOperationOwnMappedOutcome,
    execute,
    operationInputString,
    OPERATOR_MUTATION_MCP_ANNOTATIONS,
    READ_ONLY_MCP_ANNOTATIONS,
    refuseHostRecordAccess,
    requireOperatorActor,
    resolveAutoDevelopmentMcpScope,
    ROUTING_UPDATE_MCP_ANNOTATIONS
} from "./autodev-helpers.ts";
import {
    type AutoDevelopmentDiagnosticsQuery,
    createSessionDiagnosticsReader,
    registerTelemetryAndStatusOperations,
    sessionDiagnosticsOptionsSchema
} from "./autodev-telemetry-ops.ts";
import { registerWorkspaceAndGithubOperations } from "./autodev-workspaces.ts";
import { type CommandExecutionTaskSessionResolver, createCommandExecutionTaskOperations } from "./command-execution-tasks.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";
import { registerPullRequestOperations } from "./pull-requests.ts";
import { createUsageOperationDefinition } from "./usage.ts";
import { createWorkspaceGoalOperations, type WorkspaceGoalOperationsContext } from "./workspace-goals.ts";

export type { AutoDevelopmentDiagnosticsQuery } from "./autodev-telemetry-ops.ts";

/**
The canonical provider routing control operation.
*/
const PROVIDER_ROUTING_OPERATION_NAME = "update-provider-routing" as const;

const PROVIDER_CONTROL_ERROR_STATUSES = {
    autodev_control_api_bad_body: 400,
    autodev_control_api_unknown_host: 400,
    autodev_control_api_unknown_provider: 404,
    autodev_control_api_unknown_agent_role: 404,
    autodev_control_api_not_model_api_provider: 409,
    autodev_control_api_provider_disabled: 409,
    autodev_control_api_provider_cannot_delegate: 409,
    autodev_control_api_provider_check_unavailable: 503,
    autodev_control_api_provider_check_failed: 500,
    autodev_control_api_provider_routing_sync_failed: 503,
    autodev_control_api_persistence_failed: 500
};

const CONCURRENCY_CONTROL_ERROR_STATUSES = {
    autodev_control_api_conflict: 409,
    autodev_control_api_persistence_failed: 500
};

const MODEL_ENABLEMENT_ERROR_STATUSES = {
    autodev_control_api_unknown_model: 404,
    autodev_control_api_model_not_currently_routeable: 409,
    autodev_control_api_persistence_failed: 500
} as const;

const CHATGPT_TUNNEL_STATUS_ERROR_STATUSES = {
    autodev_chatgpt_tunnel_unavailable: 503
} as const;

const CHATGPT_TUNNEL_UPDATE_ERROR_STATUSES = {
    autodev_chatgpt_tunnel_apply_failed: 409
} as const;

export interface AutoDevelopmentOperationsOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly request?: typeof requestXacpxOrchestration;
    /**
    Set only inside the Router, which holds these views. Every other process
    asks the Router for them.
    */
    readonly readRoutingView?: () => Promise<unknown>;
    readonly readRuntimeStatus?: () => Promise<unknown>;
    readonly diagnostics?: (query: AutoDevelopmentDiagnosticsQuery, options?: AutoDevelopmentDiagnosticsOptions) => Promise<unknown>;
    readonly evaluationRepository?: Pick<EvaluationRepository, "listEvaluations">;
    readonly operatorActor?: string | null;
    /**
    Set only by the trusted local CLI or authenticated Control API factory (not a caller option).
    */
    readonly fullDiagnosticsAccess?: boolean;
    readonly scopedTaskEvidence?: ScopedCoordinatorTaskLookup;
    readonly chatgptBrowserTabDriver?: () => ChatgptBrowserTabDriver;
    readonly chatgptTunnel?: {
        readonly status?: typeof chatgptTunnelStatus;
        readonly runCommand?: typeof runCommand;
    };
    readonly mcpToolInventory?: {
        readonly discoverServerTools?: typeof discoverMcpServerTools;
    };
    readonly workspaceGoals?: WorkspaceGoalOperationsContext;
    readonly playtestingOptions?: NonNullable<Parameters<typeof createAutoDevelopmentPlaytestingOperations>[0]["overrides"]>;
    readonly commandExecutionTaskAdapter?: CommandsServiceTaskAdapter;
}

const nullableString = z.string().nullable();
const providerPrioritySchema = providerRolePrioritySchema.nullable();
const rolePrioritySchema = z
    .object({
        configured: providerPrioritySchema,
        effectiveGroup: z.number().nullable()
    })
    .strict();
const providerPrioritiesSchema = z.object({ orchestrator: rolePrioritySchema, subagent: rolePrioritySchema }).strict();
const assignedProviderModelSchema = z
    .object({
        model: nullableString,
        modelSource: z.string(),
        reasoningEffort: nullableString
    })
    .strict();
const effectiveProviderModelSchema = z
    .object({
        model: z.string(),
        reasoningEffort: nullableString
    })
    .nullable();
const providerEligibilitySchema = z
    .object({
        status: z.string(),
        reason: z.string().nullable(),
        detail: z.string().nullable()
    })
    .strict();
const providerModelRecordSchema = z.record(z.string(), z.unknown());
const providerDiscoverySchema = z.object({ status: z.string(), models: z.array(providerModelRecordSchema) }).strict();
const providerLimitsSchema = z.record(z.string(), z.unknown()).nullable();
const providerCapacitySchema = z
    .object({
        maxConcurrentRequests: z.number().nullable(),
        limits: providerLimitsSchema
    })
    .strict();
const providerInventoryItemSchema = z
    .object({
        id: z.string(),
        enabled: z.boolean(),
        enabledForScope: z.boolean(),
        priorities: providerPrioritiesSchema,
        assigned: assignedProviderModelSchema,
        effective: effectiveProviderModelSchema,
        eligibility: providerEligibilitySchema,
        discovery: providerDiscoverySchema,
        capacity: providerCapacitySchema,
        modelApi: z.unknown().nullable()
    })
    .strict();
const providerInventorySchema = z
    .object({
        observedAt: z.string(),
        role: z.string(),
        scope: providerRoleSchema,
        roleEnabled: z.boolean(),
        providers: z.array(providerInventoryItemSchema)
    })
    .strict();
const providerRoutingUpdateOutputSchema = z.union([providerInventorySchema, controlApiProviderRoutingUpdateResponseSchema]);

function createCommandExecutionTaskSessionResolver(
    environment: NodeJS.ProcessEnv,
    operatorActor: string | null | undefined,
    suppliedAdapter?: CommandsServiceTaskAdapter
): CommandExecutionTaskSessionResolver {
    let adapter = suppliedAdapter;
    return ({ metadata, signal }) => {
        const scope = resolveAutoDevelopmentMcpScope(environment);
        adapter ??= createCommandsServiceTaskAdapter({
            repositoryRoot: scope.workspace,
            catalogueWorkspace: scope.workspace,
            home: environment.HOME?.trim() || homedir(),
            codexHome: resolveAutoDevelopmentCodexHome(environment),
            environment
        });
        if (adapter.forTransportContext) {
            return adapter.forTransportContext({
                role: "orchestrator",
                workspace: scope.workspace,
                actor: operatorActor,
                metadata,
                ...(signal !== undefined && { signal })
            });
        }
        const actor = requireOperatorActor(operatorActor, "Reading or cancelling a Commands execution requires an operator.");
        return adapter.forScope({
            role: "orchestrator",
            workspace: scope.workspace,
            actor,
            ...(signal !== undefined && { signal })
        });
    };
}

async function runProviderControlOperation<T>(
    environment: NodeJS.ProcessEnv,
    operatorActor: string | null | undefined,
    message: string,
    operation: (actor: string) => Promise<T>
): Promise<T> {
    resolveAutoDevelopmentMcpScope(environment);
    const actor = requireOperatorActor(operatorActor, message);
    try {
        return await operation(actor);
    } catch (error) {
        if (error instanceof ProviderRoutingMutationError) {
            throw new AutoDevelopmentDiagnosticsError(error.code, error.message);
        }
        throw error;
    }
}

async function runConcurrencyControlOperation(
    environment: NodeJS.ProcessEnv,
    operatorActor: string | null | undefined,
    options: z.infer<typeof controlApiConcurrencyUpdateOptionsSchema>
): Promise<z.infer<typeof controlApiConcurrencyUpdateResponseSchema>> {
    resolveAutoDevelopmentMcpScope(environment);
    const actor = requireOperatorActor(operatorActor, "Updating orchestrator concurrency requires an operator.");
    try {
        return await updateRuntimeConcurrency(options, actor);
    } catch (error) {
        if (error instanceof ConcurrencyMutationError) {
            throw new AutoDevelopmentDiagnosticsError(error.code, error.message);
        }
        throw error;
    }
}

function chatgptTunnelServicePaths(environment: NodeJS.ProcessEnv, repositoryRoot: string) {
    const home = environment.HOME?.trim() || homedir();
    return {
        home,
        codexHome: resolveAutoDevelopmentCodexHome(environment),
        repositoryRoot
    };
}

async function readChatgptTunnelStatus(
    paths: ReturnType<typeof chatgptTunnelServicePaths>,
    readStatus: typeof chatgptTunnelStatus
): Promise<z.output<typeof chatgptTunnelStatusSchema>> {
    try {
        return chatgptTunnelStatusSchema.parse(await readStatus(paths));
    } catch {
        throw new AutoDevelopmentDiagnosticsError("autodev_chatgpt_tunnel_unavailable", "Tunnel state is unavailable or invalid.");
    }
}

async function updateChatgptTunnel(
    environment: NodeJS.ProcessEnv,
    operatorActor: string | null | undefined,
    mutation: z.output<typeof chatgptTunnelMutationSchema>,
    readStatus: typeof chatgptTunnelStatus,
    runTunnelCommand: typeof runCommand,
    signal?: AbortSignal
): Promise<z.output<typeof chatgptTunnelStatusSchema>> {
    const scope = resolveAutoDevelopmentMcpScope(environment);
    requireOperatorActor(operatorActor, "Tunnel controls require an operator.");
    const paths = chatgptTunnelServicePaths(environment, scope.workspace);
    try {
        const result = await runTunnelCommand(
            process.execPath,
            [path.join(paths.codexHome, "src/platform/chatgpt-tunnel-install.ts"), "control", paths.repositoryRoot, paths.home, paths.codexHome],
            {
                input: JSON.stringify(mutation),
                env: dependencyEnvironment(environment),
                timeoutMs: 240_000,
                stdio: "ignore",
                ...(signal !== undefined && { signal })
            }
        );
        if (result.status !== 0) throw result.error ?? new Error("Tunnel provisioning failed.");
        return await readChatgptTunnelStatus(paths, readStatus);
    } catch {
        throw new AutoDevelopmentDiagnosticsError(
            "autodev_chatgpt_tunnel_apply_failed",
            "Tunnel mutation was refused or failed. Reload status before retrying."
        );
    }
}

export function createAutoDevelopmentCli({
    environment = process.env,
    request = requestXacpxOrchestration,
    readRoutingView,
    readRuntimeStatus,
    diagnostics = readAutoDevelopmentDiagnostics,
    evaluationRepository = new EvaluationRepository(),
    operatorActor = null,
    fullDiagnosticsAccess = false,
    scopedTaskEvidence,
    chatgptBrowserTabDriver,
    chatgptTunnel,
    mcpToolInventory,
    workspaceGoals,
    playtestingOptions,
    commandExecutionTaskAdapter
}: AutoDevelopmentOperationsOptions = {}) {
    const readTunnelStatus = chatgptTunnel?.status ?? chatgptTunnelStatus;
    const runTunnelCommand = chatgptTunnel?.runCommand ?? runCommand;
    const socketPath = resolveXacpxOrchestrationSocketPath(undefined, environment);
    const playtestingOperations = createAutoDevelopmentPlaytestingOperations({
        environment,
        ...(playtestingOptions !== undefined && {
            overrides: playtestingOptions
        })
    });
    const workspaceGoalOperations = workspaceGoals ? createWorkspaceGoalOperations(workspaceGoals) : undefined;
    let registration: Promise<void> | undefined;

    const registerCoordinator = async (scope: AutoDevelopmentMcpScope): Promise<void> => {
        await request(socketPath, "coordinator.register_external", {
            coordinatorSession: scope.coordinatorSession,
            workspace: scope.workspace
        });
    };

    const ensureCoordinator = async (scope: AutoDevelopmentMcpScope): Promise<void> => {
        registration ??= registerCoordinator(scope);
        const pending = registration;
        try {
            await pending;
        } catch (error) {
            if (registration === pending) registration = undefined;
            throw error;
        }
    };

    const callRouter = async (scope: AutoDevelopmentMcpScope, method: string, parameters: Record<string, unknown>): Promise<unknown> => {
        await ensureCoordinator(scope);
        return request(socketPath, method, parameters);
    };

    /**
    Change provider settings on the running Router, which alone holds and saves
    them. The change fails when the Router does not answer.
    */
    const callProviderMutation = async (method: string, parameters: Record<string, unknown>): Promise<unknown> => {
        const scope = resolveAutoDevelopmentMcpScope(environment);
        const actor = operatorActor?.trim();
        try {
            return await callRouter(scope, method, {
                coordinatorSession: scope.coordinatorSession,
                ...(actor && { operatorActor: actor }),
                ...parameters
            });
        } catch (error) {
            if (error instanceof XacpxOrchestrationError && error.code.startsWith("autodev_control_api_")) {
                throw new ProviderRoutingMutationError(error.code, error.message);
            }
            throw error;
        }
    };

    /**
    Read a view only the Router holds: directly inside the Router, and over its
    socket from any other process, which reports the view unavailable when the
    Router does not answer.
    */
    const readRouterView = async <Schema extends z.ZodType>({
        read,
        method,
        schema,
        code,
        view
    }: {
        readonly read: (() => Promise<unknown>) | undefined;
        readonly method: string;
        readonly schema: Schema;
        readonly code: string;
        readonly view: string;
    }): Promise<z.output<Schema>> => {
        if (read) {
            resolveAutoDevelopmentMcpScope(environment);
            return schema.parse(await read());
        }
        const scope = resolveAutoDevelopmentMcpScope(environment);
        try {
            return schema.parse(await callRouter(scope, method, { coordinatorSession: scope.coordinatorSession }));
        } catch (error) {
            if (
                error instanceof XacpxOrchestrationError &&
                error.code !== "ORCHESTRATION_UNAVAILABLE" &&
                error.message !== `Unsupported XACPX orchestration RPC method: ${method}`
            )
                throw error;
            throw new AutoDevelopmentDiagnosticsError(
                code,
                `The live Router ${view} is unavailable. Verify that the local AutoDev Router is running with a compatible Runtime.`
            );
        }
    };

    const readLiveRuntimeStatus = () =>
        readRouterView({
            read: readRuntimeStatus,
            method: RUNTIME_STATUS_RPC_METHOD,
            schema: controlApiRuntimeResponseSchema,
            code: "autodev_control_api_runtime_unavailable",
            view: "status"
        });

    const readProviderCatalog = async (scope: AutoDevelopmentMcpScope) =>
        providerControlCatalogRpcResponseSchema.parse(
            await callRouter(scope, PROVIDER_CONTROL_CATALOG_RPC_METHOD, {
                coordinatorSession: scope.coordinatorSession
            })
        );

    const diagnosticsContext = { environment, diagnostics, fullDiagnosticsAccess, scopedTaskEvidence, readRuntimeStatus: readLiveRuntimeStatus };
    const readDiagnostics = createSessionDiagnosticsReader(diagnosticsContext);

    let operations = Cli.create("operations", {
        description: "AutoDev first-party operations.",
        version: "1.0.0",
        config: { flag: "config", files: [] },
        mcp: {
            name: "autodev",
            stateless: true,
            tools: { discovery: "direct" }
        }
    })
        .command(CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME, {
            description: "Read the configured ChatGPT tunnel state and health.",
            options: registerAutoDevelopmentOperationPolicy(z.object({}).strict(), {
                readOnly: true,
                httpErrorStatuses: CHATGPT_TUNNEL_STATUS_ERROR_STATUSES
            }),
            output: chatgptTunnelStatusSchema,
            mcp: {
                title: "Get ChatGPT tunnel status",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const paths = chatgptTunnelServicePaths(environment, scope.workspace);
                    return readChatgptTunnelStatus(paths, readTunnelStatus);
                })
        })
        .command(CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME, {
            description:
                "Enable, disable, forget, or rotate the ChatGPT tunnel credential using the current configuration revision. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(chatgptTunnelMutationSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 32_768,
                audit: {
                    action: "update_chatgpt_tunnel",
                    resource: () => "/control/operations/" + CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
                    changes: null,
                    failureReason: (_status, errorCode) => (errorCode === "autodev_chatgpt_tunnel_apply_failed" ? "tunnel_apply_failed" : null)
                },
                httpErrorStatuses: CHATGPT_TUNNEL_UPDATE_ERROR_STATUSES
            }),
            output: chatgptTunnelStatusSchema,
            mcp: operatorActor
                ? {
                      title: "Update ChatGPT tunnel",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error, request: httpRequest, mcp }) =>
                execute({ error }, () =>
                    updateChatgptTunnel(environment, operatorActor, options, readTunnelStatus, runTunnelCommand, mcp?.signal ?? httpRequest?.signal)
                )
        })
        .command(CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME, {
            description:
                "Update the orchestrator child concurrency limit using a compare-and-swap revision. The Router persists the change before reporting the enforced limit and reconciliation state. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(controlApiConcurrencyUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: CONCURRENCY_UPDATE_AUDIT_ACTION,
                    resource: () => CONCURRENCY_UPDATE_AUDIT_RESOURCE,
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, CONCURRENCY_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: CONCURRENCY_CONTROL_ERROR_STATUSES
            }),
            output: controlApiConcurrencyUpdateResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update Runtime concurrency",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) => execute({ error }, () => runConcurrencyControlOperation(environment, operatorActor, options))
        })
        .command(CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME, {
            description: [
                "Change whether a currently routeable provider model can be selected for routing.",
                "The Router persists the mutation before returning its reconciliation state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiModelEnablementUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: MODEL_ENABLEMENT_AUDIT_ACTION,
                    resource: (input) => {
                        const provider = operationInputString(input, "provider");
                        const model = operationInputString(input, "model");
                        return provider === undefined || model === undefined ? MODEL_ENABLEMENT_AUDIT_RESOURCE : modelResource(provider, model);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, MODEL_ENABLEMENT_ERROR_STATUSES)
                },
                httpErrorStatuses: MODEL_ENABLEMENT_ERROR_STATUSES
            }),
            output: controlApiModelPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update model enablement",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Updating model enablement requires an operator.");
                    try {
                        return await updateModelEnablement(options, actor);
                    } catch (handlerError) {
                        if (handlerError instanceof ModelEnablementMutationError) {
                            throw new AutoDevelopmentDiagnosticsError(handlerError.code, handlerError.message);
                        }
                        throw handlerError;
                    }
                })
        })
        .command("get-model-catalog", {
            description: [
                "Read operator-assigned and currently discovered provider models with catalog display names,",
                "enablement, and convergence status."
            ].join(" "),
            options: z.object({}).strict(),
            output: controlApiModelsResponseSchema,
            mcp: {
                title: "Get AutoDev model catalog",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return controlApiModelsResponseSchema.parse(
                        await callRouter(scope, "provider.model-catalog", {
                            coordinatorSession: scope.coordinatorSession
                        })
                    );
                })
        })
        .command(CONTROL_API_PROVIDERS_OPERATION_NAME, {
            description: "Read the Runtime provider catalog with routing, health, quota, and reconciliation observations.",
            options: z.object({}).strict(),
            output: controlApiProvidersResponseSchema,
            mcp: {
                title: "Get AutoDev providers",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const catalog = await readProviderCatalog(scope);
                    return controlApiProvidersResponseSchema.parse(catalog.providers);
                })
        })
        .command(CONTROL_API_PROVIDER_MODELS_OPERATION_NAME, {
            description: "Read the Runtime's current provider model discovery snapshots without starting discovery.",
            options: z.object({}).strict(),
            output: controlApiProviderModelsResponseSchema,
            mcp: {
                title: "Get provider model discovery",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const catalog = await readProviderCatalog(scope);
                    return controlApiProviderModelsResponseSchema.parse(catalog.models);
                })
        })
        .command(CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME, {
            description: "Read the Runtime's latest provider CLI version observations without starting CLI reads.",
            options: z.object({}).strict(),
            output: controlApiProviderVersionsResponseSchema,
            mcp: {
                title: "Get provider CLI versions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const catalog = await readProviderCatalog(scope);
                    return controlApiProviderVersionsResponseSchema.parse(catalog.versions);
                })
        })
        .command(CONTROL_API_ROUTING_OPERATION_NAME, {
            description: "Read the current router policy, active routes, cooldowns, and allocation verdicts.",
            options: z.object({}).strict(),
            output: controlApiRoutingResponseSchema,
            mcp: {
                title: "Get AutoDev routing",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () =>
                    readRouterView({
                        read: readRoutingView,
                        method: PROVIDER_ROUTING_VIEW_RPC_METHOD,
                        schema: controlApiRoutingResponseSchema,
                        code: "autodev_control_api_routing_unavailable",
                        view: "routing view"
                    })
                )
        })
        .command("list-model-providers", {
            description: [
                "Read current AutoDev Router provider enablement, priorities, assigned and effective models and reasoning effort, discovered models,",
                "eligibility, capacity limits, and model-API host readiness for one role."
            ].join(" "),
            options: z.object({ role: z.string().trim().min(1).optional() }).strict(),
            output: providerInventorySchema,
            mcp: {
                title: "List AutoDev model providers",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return providerInventorySchema.parse(
                        await callRouter(scope, "provider.list", {
                            coordinatorSession: scope.coordinatorSession,
                            role: options.role ?? "default"
                        })
                    );
                })
        })
        .command(CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME, {
            description:
                "Run the Router's live provider check and refresh its model listing. A passing probe clears probe-failure cooldown evidence without changing provider-declared quota state. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(controlApiProviderCheckOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: PROVIDER_CONTROL_AUDIT_ACTIONS.check,
                    resource: (input) =>
                        providerControlOperationAuditResource(CONTROL_API_PROVIDER_REFRESH_OPERATION_NAME, operationInputString(input, "provider")),
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: controlApiProviderCheckResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Refresh provider discovery",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    runProviderControlOperation(environment, operatorActor, "Checking a provider requires an operator.", (actor) =>
                        runProviderCheck(options, actor)
                    )
                )
        })
        .command(CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME, {
            description: [
                "Change how many agents the Router lets a provider run at once, per session and across all sessions. Null means Unlimited, and an omitted limit",
                "keeps its value. The change is shared and lasts until it is changed again; list-model-providers reports the current limits."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiProviderLimitsUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: PROVIDER_CONTROL_AUDIT_ACTIONS.limits,
                    resource: (input) =>
                        providerControlOperationAuditResource(
                            CONTROL_API_PROVIDER_LIMITS_UPDATE_OPERATION_NAME,
                            operationInputString(input, "provider")
                        ),
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: controlApiProviderLimitsPatchResponseSchema,
            mcp: {
                title: "Update provider limits",
                annotations: ROUTING_UPDATE_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, async () =>
                    controlApiProviderLimitsPatchResponseSchema.parse(
                        await callProviderMutation(PROVIDER_LIMITS_UPDATE_RPC_METHOD, { limits: options })
                    )
                )
        })
        .command(CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME, {
            description:
                "Choose a registered agent CLI host for a model-API provider, or return it to the protocol default with null. Existing sessions keep their pinned executor. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(controlApiProviderHostUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: PROVIDER_CONTROL_AUDIT_ACTIONS.host,
                    resource: (input) =>
                        providerControlOperationAuditResource(
                            CONTROL_API_PROVIDER_HOST_UPDATE_OPERATION_NAME,
                            operationInputString(input, "provider")
                        ),
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: controlApiProviderHostPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update provider host",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    runProviderControlOperation(environment, operatorActor, "Changing a provider host requires an operator.", (actor) =>
                        updateProviderHost(options, actor)
                    )
                )
        })
        .command(CONTROL_API_PROVIDERS_RESET_OPERATION_NAME, {
            description: "Reset provider routing overrides to their configured defaults after explicit confirmation. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(controlApiProvidersResetRequestSchema, {
                requiredRole: "operator",
                audit: {
                    action: PROVIDER_CONTROL_AUDIT_ACTIONS.reset,
                    resource: () => providerControlOperationAuditResource(CONTROL_API_PROVIDERS_RESET_OPERATION_NAME),
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES)
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: controlApiProvidersResetResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Reset provider settings",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () =>
                    runProviderControlOperation(environment, operatorActor, "Resetting provider settings requires an operator.", (actor) =>
                        resetProviderSettings(options, actor)
                    )
                )
        })
        .command(PROVIDER_ROUTING_OPERATION_NAME, {
            description: [
                "Change canonical Router settings for one provider: global enablement, orchestrator or subagent priority, assigned model and reasoning effort,",
                "or a named subagent model. To direct a child task, update the routing policy first, then create and manage it with the XACPX tools."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(providerRoutingUpdateSchema, {
                requiredRole: "operator",
                audit: {
                    action: (input) => {
                        if (operationInputString(input, "agentRole") !== undefined) return PROVIDER_CONTROL_AUDIT_ACTIONS.agentModel;
                        if (operationInputString(input, "scope") !== undefined) return PROVIDER_CONTROL_AUDIT_ACTIONS.role;
                        if (typeof input === "object" && input !== null && !Array.isArray(input) && "enabled" in input) {
                            return PROVIDER_CONTROL_AUDIT_ACTIONS.enabled;
                        }
                        return PROVIDER_CONTROL_AUDIT_ACTIONS.routing;
                    },
                    resource: (input) => {
                        const provider = operationInputString(input, "provider");
                        return provider === undefined
                            ? `/control/operations/${PROVIDER_ROUTING_OPERATION_NAME}`
                            : providerControlOperationAuditResource(PROVIDER_ROUTING_OPERATION_NAME, provider);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, PROVIDER_CONTROL_ERROR_STATUSES),
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode === "VALIDATION_ERROR" || status === 400) return "invalid_body";
                        return "provider_routing_update_failed";
                    },
                    transportFailureReason: "provider_routing_update_failed"
                },
                httpErrorStatuses: PROVIDER_CONTROL_ERROR_STATUSES
            }),
            output: providerRoutingUpdateOutputSchema,
            mcp: {
                title: "Update AutoDev provider routing",
                annotations: ROUTING_UPDATE_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const routingUpdate = {
                        provider: options.provider.trim(),
                        ...(options.enabled !== undefined && {
                            enabled: options.enabled
                        }),
                        ...(options.scope && { scope: options.scope }),
                        ...(options.agentRole && {
                            agentRole: options.agentRole.trim()
                        }),
                        ...(options.priority !== undefined && {
                            priority: options.priority
                        }),
                        ...(options.model !== undefined && {
                            model: options.model === null ? null : options.model.trim()
                        }),
                        ...(options.reasoningEffort !== undefined && {
                            reasoningEffort: options.reasoningEffort === null ? null : options.reasoningEffort.trim()
                        })
                    };
                    return providerRoutingUpdateOutputSchema.parse(await callProviderMutation("provider.update", routingUpdate));
                })
        });

    operations = operations.command(
        createCommandExecutionTaskOperations(createCommandExecutionTaskSessionResolver(environment, operatorActor, commandExecutionTaskAdapter))
    );

    registerTelemetryAndStatusOperations(operations, diagnosticsContext);
    registerCatalogOperations(operations, {
        environment,
        operatorActor,
        fullDiagnosticsAccess,
        evaluationRepository,
        ...(mcpToolInventory?.discoverServerTools !== undefined && {
            discoverServerTools: mcpToolInventory.discoverServerTools
        })
    });
    registerWorkspaceAndGithubOperations(operations, { environment, operatorActor });
    registerPullRequestOperations(operations, { environment });
    registerChatgptAndAdmissionOperations(operations, {
        environment,
        operatorActor,
        fullDiagnosticsAccess,
        ...(chatgptBrowserTabDriver !== undefined && { chatgptBrowserTabDriver }),
        readSessionDiagnostics: (sessionId) => {
            const parsed = sessionDiagnosticsOptionsSchema.parse({ sessionId, includeEfficiency: true });
            return readDiagnostics({ kind: "session", ...parsed }, sessionDiagnosticsReportSchema);
        }
    });

    const usage = createUsageOperationDefinition({ environment, readRuntimeStatus: readLiveRuntimeStatus });
    const operationsWithUsage = operations.command("get-usage", {
        ...usage,
        run: fullDiagnosticsAccess ? usage.run : ({ error }) => execute({ error }, refuseHostRecordAccess)
    });
    if (!workspaceGoalOperations) return operationsWithUsage.command(playtestingOperations);
    return operationsWithUsage.command(workspaceGoalOperations).command(playtestingOperations);
}
