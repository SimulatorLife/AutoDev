/**
Catalog, agent, hook, prompt, skill, permission, MCP, and evaluation operations
for the canonical AutoDev CLI.
*/

import {
    CONTROL_API_AGENT_DETAIL_OPERATION_NAME,
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_AGENTS_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_SCHEMA_ID,
    CONTROL_API_HOOKS_APPLIED_OPERATION_NAME,
    CONTROL_API_HOOKS_OPERATION_NAME,
    CONTROL_API_MCP_APPLIED_OPERATION_NAME,
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCP_RUNTIME_OPERATION_NAME,
    CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME,
    CONTROL_API_MCP_TOOL_INVENTORY_OPERATION_NAME,
    CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
    CONTROL_API_PERMISSIONS_OPERATION_NAME,
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    CONTROL_API_TOOLS_OPERATION_NAME,
    controlApiAgentDetailOptionsSchema,
    controlApiAgentDetailResponseSchema,
    controlApiAgentEnablementPatchResponseSchema,
    controlApiAgentEnablementUpdateOptionsSchema,
    controlApiAgentsResponseSchema,
    controlApiEvaluationsResponseSchema,
    controlApiHooksAppliedResponseSchema,
    controlApiHooksResponseSchema,
    controlApiMcpAppliedResponseSchema,
    controlApiMcpRuntimeResponseSchema,
    controlApiMcpServerPatchOperationOptionsSchema,
    controlApiMcpServerPatchResponseSchema,
    type ControlApiMcpsResponse,
    controlApiMcpsResponseSchema,
    type ControlApiMcpToolInventoryResponse,
    controlApiMcpToolInventoryResponseSchema,
    controlApiPermissionsResponseSchema,
    controlApiPromptDetailResponseSchema,
    controlApiPromptsResponseSchema,
    controlApiPromptVersionResponseSchema,
    controlApiPromptVersionsResponseSchema,
    controlApiSkillContentResponseSchema,
    controlApiSkillsResponseSchema,
    controlApiToolsRequestSchema,
    controlApiToolsResponseSchema,
    MCP_TOOL_INVENTORY_MAX_ROLES,
    mcpToolInventoryOptionsSchema,
    type McpToolInventoryRole
} from "@simulatorlife/autodev-core";
import {
    type EvaluationRepository,
    EvaluationSourceUnavailableError,
    RULE_SYNC_COMMAND_HISTORY_MAX_PAGE_SIZE,
    RULE_SYNC_COMMAND_HISTORY_PAGE_SIZE
} from "@simulatorlife/autodev-data";
import { type Cli, z } from "incur";

import { AgentEnablementMutationError, updateAgentEnablement } from "../control-api/agent-mutations.ts";
import {
    AGENT_ENABLEMENT_AUDIT_ACTION,
    AGENT_ENABLEMENT_AUDIT_RESOURCE,
    agentAuditResource,
    readAgentDetail,
    readAgentsCatalog
} from "../control-api/agents-catalog.ts";
import { hooksAppliedView, readHooksCatalog } from "../control-api/hooks-applied.ts";
import { mcpAppliedView } from "../control-api/mcp-applied.ts";
import { readMcpCatalog } from "../control-api/mcp-catalog.ts";
import {
    defaultMcpCodexHome,
    MCP_SERVER_MUTATION_AUDIT_ACTION,
    MCP_SERVER_MUTATION_AUDIT_RESOURCE,
    mcpServerMutationAuditResource,
    McpServerMutationError,
    updateMcpServer
} from "../control-api/mcp-mutations.ts";
import { mcpRuntimeView } from "../control-api/mcp-runtime.ts";
import { readControlApiPermissionsView } from "../control-api/permissions-view.ts";
import {
    defaultCodexHomeForReconciliation,
    readPromptDetail,
    readPromptsCatalog,
    readPromptVersion,
    readPromptVersions
} from "../control-api/prompt-catalog.ts";
import { readSkillContent, readSkillsCatalog } from "../control-api/skill-catalog.ts";
import { discoverMcpServerTools } from "../mcp/tool-inventory.ts";
import { AutoDevelopmentDiagnosticsError, resolveAutoDevelopmentCodexHome } from "./autodev-diagnostics.ts";
import {
    doesOperationOwnMappedOutcome,
    execute,
    operationInputString,
    OPERATOR_MUTATION_MCP_ANNOTATIONS,
    READ_ONLY_MCP_ANNOTATIONS,
    requireHostRecordAccess,
    requireOperatorActor,
    resolveAutoDevelopmentMcpScope
} from "./autodev-helpers.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";
import { readToolsCatalog } from "./tools-catalog.ts";

const PROMPT_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;
const COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const PROMPT_VERSION_HASH_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SKILL_NAME_PATTERN = /^[a-z0-9-]{1,64}$/u;

const AGENT_ENABLEMENT_ERROR_STATUSES = {
    autodev_control_api_unknown_agent: 404,
    autodev_control_api_agent_alias_unavailable: 409,
    autodev_control_api_agent_enablement_conflict: 409,
    autodev_control_api_persistence_failed: 500
} as const;

const MCP_SERVER_MUTATION_ERROR_STATUSES = {
    autodev_control_mcp_revision_conflict: 409,
    autodev_control_mcp_invalid_declaration: 400,
    autodev_control_mcp_apply_failed: 503,
    autodev_control_mcp_gateway_reconcile_failed: 503
} as const;

export interface CatalogOperationsContext {
    readonly environment: NodeJS.ProcessEnv;
    readonly operatorActor: string | null;
    readonly fullDiagnosticsAccess: boolean;
    readonly evaluationRepository: Pick<EvaluationRepository, "listEvaluations">;
    readonly discoverServerTools?: typeof discoverMcpServerTools;
}

export function registerCatalogOperations(operations: Cli.Cli, context: CatalogOperationsContext): void {
    const { environment, operatorActor, fullDiagnosticsAccess, evaluationRepository, discoverServerTools = discoverMcpServerTools } = context;

    operations
        .command(CONTROL_API_PERMISSIONS_OPERATION_NAME, {
            description: "Read the canonical RuleSync permissions and configured tool boundaries.",
            options: z.object({}).strict(),
            output: controlApiPermissionsResponseSchema,
            mcp: {
                title: "Get AutoDev permissions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readControlApiPermissionsView(scope.workspace, defaultCodexHomeForReconciliation(environment));
                })
        })
        .command(CONTROL_API_MCP_CATALOG_OPERATION_NAME, {
            description: "Read the canonical MCP declarations and workspace-scoped gateway trust state.",
            options: z.object({}).strict(),
            output: controlApiMcpsResponseSchema,
            mcp: {
                title: "Get AutoDev MCP catalog",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readMcpCatalog(scope.workspace, environment);
                })
        })
        .command(CONTROL_API_MCP_RUNTIME_OPERATION_NAME, {
            description: "Read gateway observations of MCP calls, health, in-flight work and native task scopes.",
            options: z.object({}).strict(),
            output: controlApiMcpRuntimeResponseSchema,
            mcp: {
                title: "Get MCP runtime observations",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    requireHostRecordAccess(fullDiagnosticsAccess);
                    return mcpRuntimeView(resolveAutoDevelopmentCodexHome(environment));
                })
        })
        .command(CONTROL_API_MCP_APPLIED_OPERATION_NAME, {
            description: "Read the MCP launch configuration the Runtime applied, with its reconciliation against the canonical declaration.",
            options: z.object({}).strict(),
            output: controlApiMcpAppliedResponseSchema,
            mcp: {
                title: "Get applied MCP configuration",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return mcpAppliedView(scope.workspace, resolveAutoDevelopmentCodexHome(environment));
                })
        })
        .command(CONTROL_API_MCP_TOOL_INVENTORY_OPERATION_NAME, {
            description: "List native MCP tools for a declared server across its configured role surfaces through the installed role-scoped gateway.",
            options: registerAutoDevelopmentOperationPolicy(mcpToolInventoryOptionsSchema, {
                httpErrorStatuses: {
                    autodev_control_api_mcp_catalogue_unavailable: 503,
                    autodev_control_api_unknown_mcp_server: 404,
                    autodev_control_api_mcp_inventory_limit: 503
                }
            }),
            output: controlApiMcpToolInventoryResponseSchema,
            mcp: {
                title: "Get MCP tool inventory",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    let catalogue: ControlApiMcpsResponse;
                    try {
                        catalogue = await readMcpCatalog(scope.workspace, environment);
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_control_api_mcp_catalogue_unavailable",
                            "The canonical MCP declaration could not be read."
                        );
                    }
                    if (catalogue.valid !== true) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_control_api_mcp_catalogue_unavailable",
                            "The canonical MCP declaration is not available for tool discovery."
                        );
                    }
                    const server = catalogue.servers.find((entry) => entry.name === options.server && entry.declared);
                    if (!server) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_control_api_unknown_mcp_server",
                            "The canonical MCP declaration has no backend with that name."
                        );
                    }
                    if (server.roles.length > MCP_TOOL_INVENTORY_MAX_ROLES) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_control_api_mcp_inventory_limit",
                            "The server has more role surfaces than the inventory read can safely inspect."
                        );
                    }

                    const codexHome = resolveAutoDevelopmentCodexHome(environment);
                    const roles = await Promise.all(
                        server.roles.map(async (role): Promise<McpToolInventoryRole> => {
                            try {
                                return {
                                    role,
                                    ...(await discoverServerTools(codexHome, role, options.server))
                                };
                            } catch {
                                return {
                                    role,
                                    status: "unavailable",
                                    reason: "gateway_unavailable",
                                    tools: []
                                };
                            }
                        })
                    );
                    const observedRoles = roles.filter((role) => role.status !== "unavailable").length;
                    const coverage = roles.every((role) => role.status === "observed") ? "complete" : observedRoles === 0 ? "unavailable" : "partial";
                    return {
                        schema: CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID,
                        server: options.server,
                        observedAt: observedRoles > 0 ? new Date().toISOString() : null,
                        coverage,
                        roles
                    } satisfies ControlApiMcpToolInventoryResponse;
                })
        })
        .command(CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME, {
            description: [
                "Update one MCP server's launch configuration in the canonical declaration using a compare-and-swap on its revision.",
                "The Runtime applies the projection and reconciles the shared gateway before returning the resulting state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiMcpServerPatchOperationOptionsSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 4096,
                audit: {
                    action: MCP_SERVER_MUTATION_AUDIT_ACTION,
                    resource: (input) => {
                        const name = operationInputString(input, "name");
                        return name === undefined ? MCP_SERVER_MUTATION_AUDIT_RESOURCE : mcpServerMutationAuditResource(name);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, MCP_SERVER_MUTATION_ERROR_STATUSES),
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode === "VALIDATION_ERROR") return "invalid_body";
                        if (errorCode === "autodev_control_mcp_revision_conflict") return "revision_conflict";
                        if (errorCode === "autodev_control_mcp_invalid_declaration") return "invalid_declaration";
                        if (errorCode === "autodev_control_mcp_apply_failed") return "projection_apply_failed";
                        if (errorCode === "autodev_control_mcp_gateway_reconcile_failed") return "gateway_reconcile_failed";
                        return "mcp_mutation_failed";
                    },
                    transportFailureReason: "mcp_mutation_failed"
                },
                httpErrorStatuses: MCP_SERVER_MUTATION_ERROR_STATUSES
            }),
            output: controlApiMcpServerPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update an MCP server",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Updating the canonical MCP declaration requires an operator.");
                    try {
                        return await updateMcpServer({
                            repositoryRoot: scope.workspace,
                            codexHome: defaultMcpCodexHome(environment),
                            ...(environment.HOME !== undefined && {
                                home: environment.HOME.trim()
                            }),
                            actor,
                            request: options
                        });
                    } catch (handlerError) {
                        if (handlerError instanceof McpServerMutationError) {
                            throw new AutoDevelopmentDiagnosticsError(handlerError.code, handlerError.message);
                        }
                        throw handlerError;
                    }
                })
        })
        .command(CONTROL_API_TOOLS_OPERATION_NAME, {
            description: "Read the canonical tool catalog with source authority, role exposure, and source-observation status.",
            options: controlApiToolsRequestSchema,
            output: controlApiToolsResponseSchema,
            mcp: {
                title: "Get AutoDev tools catalog",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readToolsCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_AGENTS_OPERATION_NAME, {
            description: "Read configured agent roles, prompt availability, provider eligibility, and Runtime enablement state.",
            options: z.object({}).strict(),
            output: controlApiAgentsResponseSchema,
            mcp: {
                title: "Get AutoDev agents",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readAgentsCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_AGENT_DETAIL_OPERATION_NAME, {
            description: "Read one configured agent role with its prompt, provider eligibility, enablement, and reconciliation state.",
            options: registerAutoDevelopmentOperationPolicy(controlApiAgentDetailOptionsSchema, {
                httpErrorStatuses: {
                    autodev_control_api_unknown_agent: 404,
                    autodev_control_api_execution_contract_not_observed: 503
                }
            }),
            output: controlApiAgentDetailResponseSchema,
            mcp: {
                title: "Get AutoDev agent detail",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readAgentDetail(options.role, scope.workspace, environment);
                    if (result.status === "found") return result.detail;
                    if (result.status === "unknown") {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_agent", "Unknown agent role.");
                    }
                    throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                })
        })
        .command(CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME, {
            description: [
                "Update one Agent's Runtime-owned enablement state using a compare-and-swap on its revision.",
                "The Router persists the mutation before returning its reconciliation state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiAgentEnablementUpdateOptionsSchema, {
                requiredRole: "operator",
                audit: {
                    action: AGENT_ENABLEMENT_AUDIT_ACTION,
                    resource: (input) => {
                        const role = operationInputString(input, "role");
                        return role === undefined ? AGENT_ENABLEMENT_AUDIT_RESOURCE : agentAuditResource(role);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => doesOperationOwnMappedOutcome(status, errorCode, AGENT_ENABLEMENT_ERROR_STATUSES),
                    failureReason: (status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        if (errorCode === "VALIDATION_ERROR" || status === 400) return "invalid_body";
                        if (errorCode === "autodev_control_api_unknown_agent") return "unknown_agent";
                        if (errorCode === "autodev_control_api_agent_alias_unavailable") return "agent_alias_unavailable";
                        if (errorCode === "autodev_control_api_agent_enablement_conflict") return "revision_conflict";
                        if (errorCode === "autodev_control_api_persistence_failed") return "persistence_failed";
                        return "agent_enablement_failed";
                    },
                    transportFailureReason: "agent_enablement_failed"
                },
                httpErrorStatuses: AGENT_ENABLEMENT_ERROR_STATUSES
            }),
            output: controlApiAgentEnablementPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update Agent enablement",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Updating Agent enablement requires an operator.");
                    try {
                        return await updateAgentEnablement(options, actor);
                    } catch (handlerError) {
                        if (handlerError instanceof AgentEnablementMutationError) {
                            throw new AutoDevelopmentDiagnosticsError(handlerError.code, handlerError.message);
                        }
                        throw handlerError;
                    }
                })
        })
        .command(CONTROL_API_HOOKS_OPERATION_NAME, {
            description: "Read the canonical hook declaration for the Runtime-managed Codex target.",
            options: z.object({}).strict(),
            output: controlApiHooksResponseSchema,
            mcp: {
                title: "Get AutoDev hooks",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readHooksCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_HOOKS_APPLIED_OPERATION_NAME, {
            description: "Read the Codex hook projection the Runtime applied alongside its canonical declaration.",
            options: z.object({}).strict(),
            output: controlApiHooksAppliedResponseSchema,
            mcp: {
                title: "Get applied AutoDev hooks",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return hooksAppliedView(scope.workspace, resolveAutoDevelopmentCodexHome(environment));
                })
        })
        .command(CONTROL_API_PROMPTS_OPERATION_NAME, {
            description: "Read the canonical RuleSync prompt collection.",
            options: z.object({}).strict(),
            output: controlApiPromptsResponseSchema,
            mcp: {
                title: "Get AutoDev prompts",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readPromptsCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_PROMPT_DETAIL_OPERATION_NAME, {
            description: "Read one canonical command or role prompt with its current Runtime projection state.",
            options: z
                .object({
                    name: z.string().regex(PROMPT_NAME_PATTERN).describe("Canonical command or role prompt name.")
                })
                .strict(),
            output: controlApiPromptDetailResponseSchema,
            mcp: {
                title: "Get an AutoDev prompt",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readPromptDetail(options.name, scope.workspace, environment);
                    if (result.status === "found") return result.detail;
                    if (result.status === "unknown") {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_prompt", "Unknown prompt.");
                    }
                    throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                })
        })
        .command(CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME, {
            description: "List a bounded page of committed versions for one canonical RuleSync command.",
            options: z
                .object({
                    name: z.string().regex(COMMAND_NAME_PATTERN).describe("Canonical RuleSync command name."),
                    offset: z.coerce.number().int().min(0).default(0).describe("Zero-based history offset."),
                    limit: z.coerce
                        .number()
                        .int()
                        .min(1)
                        .max(RULE_SYNC_COMMAND_HISTORY_MAX_PAGE_SIZE)
                        .default(RULE_SYNC_COMMAND_HISTORY_PAGE_SIZE)
                        .describe("Maximum number of versions to return.")
                })
                .strict(),
            output: controlApiPromptVersionsResponseSchema,
            mcp: {
                title: "List prompt versions",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readPromptVersions(
                        options.name,
                        {
                            offset: options.offset,
                            limit: options.limit
                        },
                        scope.workspace
                    );
                    if (result.status === "found") return result.detail;
                    throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_prompt", "Unknown prompt.");
                })
        })
        .command(CONTROL_API_PROMPT_VERSION_OPERATION_NAME, {
            description: "Read one immutable committed RuleSync prompt version and its diff.",
            options: z
                .object({
                    name: z.string().regex(COMMAND_NAME_PATTERN).describe("Canonical RuleSync command name."),
                    versionHash: z.string().regex(PROMPT_VERSION_HASH_PATTERN).describe("Commit revision containing the version.")
                })
                .strict(),
            output: controlApiPromptVersionResponseSchema,
            mcp: {
                title: "Get a prompt version",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readPromptVersion(options.name, options.versionHash, scope.workspace);
                    if (result.status === "found") return result.detail;
                    if (result.status === "unknown") {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_unknown_prompt_version", "Unknown committed prompt version.");
                    }
                    throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                })
        })
        .command(CONTROL_API_SKILLS_OPERATION_NAME, {
            description: "Read canonical RuleSync skills, Runtime install scopes and observed usage.",
            options: z.object({}).strict(),
            output: controlApiSkillsResponseSchema,
            mcp: {
                title: "Get AutoDev skills",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readSkillsCatalog(scope.workspace, environment);
                })
        })
        .command(CONTROL_API_SKILL_CONTENT_OPERATION_NAME, {
            description: "Read one canonical RuleSync skill source with its current installed-source state.",
            options: z
                .object({
                    name: z.string().regex(SKILL_NAME_PATTERN).describe("Canonical RuleSync skill name.")
                })
                .strict(),
            output: controlApiSkillContentResponseSchema,
            mcp: {
                title: "Get AutoDev skill content",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const result = readSkillContent(options.name, scope.workspace, environment);
                    if (result.status === "found") return result.content;
                    throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                })
        })
        .command(CONTROL_API_EVALUATIONS_OPERATION_NAME, {
            description: "Read a bounded window of retained evaluation results from the telemetry store.",
            options: z.object({}).strict(),
            output: controlApiEvaluationsResponseSchema,
            mcp: {
                title: "Get AutoDev evaluation results",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    resolveAutoDevelopmentMcpScope(environment);
                    try {
                        const page = await evaluationRepository.listEvaluations();
                        return controlApiEvaluationsResponseSchema.parse({
                            schema: CONTROL_API_EVALUATIONS_SCHEMA_ID,
                            source: "openlit_evaluation",
                            readOnly: true,
                            totalEvaluations: page.total,
                            truncated: page.total > page.results.length,
                            evaluations: page.results
                        });
                    } catch (handlerError) {
                        if (handlerError instanceof EvaluationSourceUnavailableError) {
                            throw new AutoDevelopmentDiagnosticsError(
                                "autodev_control_evaluations_unavailable",
                                "Evaluation history is unavailable from the telemetry store."
                            );
                        }
                        throw handlerError;
                    }
                })
        });
}
