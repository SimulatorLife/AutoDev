import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";

import {
    CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME,
    controlApiAgentEnablementUpdateRoleSchema,
    controlApiMcpServerPatchOperationOptionsSchema,
    controlApiGithubManagedJobUpdateOptionsSchema,
    controlApiGithubWorkflowEnablementUpdateOptionsSchema
} from "@simulatorlife/autodev-core";
import { Cli as IncurCli, Mcp as IncurMcp, Openapi as IncurOpenapi, z as IncurZod } from "incur";

import { GITHUB_CONTROL_MUTATION_OPERATIONS, GITHUB_CONTROL_OPERATION_NAMES, PROVIDER_ROUTING_OPERATION_NAME } from "../operations/autodev.ts";
import { AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA, type AutoDevelopmentOperationPolicyMetadata } from "../operations/policy-metadata.ts";
import { errorBody, sendJson } from "../router/proxy.ts";
import { GITHUB_CONTROL_AUDIT_RESOURCE, GITHUB_CONTROL_ERROR_STATUS, githubManagedJobAuditResource, githubWorkflowAuditResource } from "./github.ts";
import { MCP_SERVER_MUTATION_AUDIT_RESOURCE, mcpServerMutationAuditResource } from "./mcp-mutations.ts";
import { AGENT_ENABLEMENT_AUDIT_RESOURCE, agentAuditResource } from "./agents-catalog.ts";
import { readControlApiJsonObject } from "./json-request-body.ts";
import { CONTROL_API_OPERATIONS_PATH } from "./operations-path.ts";
import { CONTROL_API_PROVIDERS_PATH } from "./provider-path.ts";
import { providerRoutingUpdateSchema } from "../shared/provider-routing-contract.ts";

export { CONTROL_API_OPERATIONS_PATH };

type AutoDevelopmentOperationsFetch = (request: Request) => Response | Promise<Response>;

export interface AutoDevelopmentOperationActor {
    readonly actor: string;
    readonly role: "viewer" | "operator";
}

export interface AutoDevelopmentOperationAudit {
    readonly actor: AutoDevelopmentOperationActor;
    readonly operation: string;
    readonly outcome: "ok" | "denied" | "error";
    readonly workspaceId?: string;
    readonly resource?: string;
    readonly reason?: string;
}

export interface AutoDevelopmentOperationsRouteOptions {
    readonly cli: IncurCli.Cli;
    readonly fetch: AutoDevelopmentOperationsFetch;
    readonly audit?: (record: AutoDevelopmentOperationAudit) => void;
}

const CONTROL_VARY_HEADER = "Authorization, X-AutoDev-Actor";
const COMMAND_NAME_SEPARATOR = /\s+/;
const HTTP_METHOD_NAMES = new Set(["delete", "get", "head", "options", "patch", "post", "put", "trace"]);

function sendOperationError(response: ServerResponse, status: number, code: string, message: string): void {
    sendJson(response, status, errorBody(message, "autodev_control_api_error", { code }), {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
}

function operationFromPath(pathname: string): string {
    return (
        pathname
            .slice(CONTROL_API_OPERATIONS_PATH.length)
            .split("/")
            .findLast((segment) => segment.length > 0) ?? "index"
    );
}

type GeneratedOpenApiPaths = Record<string, Record<string, unknown>>;

interface CanonicalOperationDefinition {
    readonly route: string;
    readonly metadata: AutoDevelopmentOperationPolicyMetadata | undefined;
}

interface CanonicalOperationCatalog {
    readonly paths: GeneratedOpenApiPaths;
    readonly definitionsByName: ReadonlyMap<string, CanonicalOperationDefinition>;
    readonly definitionsByRoute: ReadonlyMap<string, CanonicalOperationDefinition>;
    readonly methodsByRoute: ReadonlyMap<string, ReadonlySet<string>>;
}

interface OperationPolicy {
    readonly operation: string;
    readonly mutation: boolean;
    readonly requiredRole: AutoDevelopmentOperationPolicyMetadata["requiredRole"];
    readonly maxRequestBodyBytes: AutoDevelopmentOperationPolicyMetadata["maxRequestBodyBytes"];
    readonly knownPath: boolean;
    readonly isMethodSupported: boolean;
}

function commandRoute(segments: string[]): string {
    return segments.length === 0 ? "/" : `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
}

/**
Build the gateway's authorization view from Incur's generated HTTP methods
and typed policy attached to canonical Zod input schemas. MCP annotations stay
client hints and do not decide access.
*/
function canonicalOperationCatalog(cli: IncurCli.Cli): CanonicalOperationCatalog {
    type IncurCommandEntry = Record<string, unknown>;
    const commands = IncurCli.toCommands.get(cli);
    if (!commands) {
        return { paths: {}, definitionsByName: new Map(), definitionsByRoute: new Map(), methodsByRoute: new Map() };
    }

    const toolsByCommand = new Map<unknown, IncurMcp.ToolEntry>();
    for (const tool of IncurMcp.collectTools(commands, [])) toolsByCommand.set(tool.command, tool);

    const definitionsByName = new Map<string, CanonicalOperationDefinition>();
    const definitionsByRoute = new Map<string, CanonicalOperationDefinition>();
    const addCommand = (entry: IncurCommandEntry, segments: string[], names: string[]): void => {
        const route = commandRoute(segments);
        const schema = entry.options;
        const metadata =
            schema && typeof schema === "object" ? AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.get(schema as IncurZod.ZodType) : undefined;
        const definition = { route, metadata };
        definitionsByRoute.set(route, definition);
        definitionsByName.set(names.join("_"), definition);
        definitionsByName.set(segments.join("_"), definition);

        const tool = toolsByCommand.get(entry);
        if (tool) definitionsByName.set(tool.name, definition);
    };

    const visitCommands = (entries: ReadonlyMap<string, unknown>, prefix: string[], namePrefix: string[]): void => {
        for (const [name, value] of entries) {
            if (!value || typeof value !== "object") continue;
            const entry = value as IncurCommandEntry;
            if ("_alias" in entry || "_fetch" in entry) continue;

            const segments = [...prefix, ...name.split(COMMAND_NAME_SEPARATOR).filter(Boolean)];
            const names = [...namePrefix, name];
            if (entry._group === true) {
                if (entry.root && typeof entry.root === "object") addCommand(entry.root as IncurCommandEntry, segments, names);
                if (entry.commands instanceof Map) visitCommands(entry.commands as ReadonlyMap<string, unknown>, segments, names);
            } else {
                addCommand(entry, segments, names);
            }
        }
    };

    visitCommands(commands, [], []);
    const specification = IncurOpenapi.fromCli(cli);
    const paths = (specification.paths ?? {}) as GeneratedOpenApiPaths;
    const methodsByRoute = new Map<string, Set<string>>();
    for (const [template, pathItem] of Object.entries(paths)) {
        const route = operationRouteBase(template);
        const methods = methodsByRoute.get(route) ?? new Set<string>();
        for (const method of Object.keys(pathItem)) if (HTTP_METHOD_NAMES.has(method)) methods.add(method);
        methodsByRoute.set(route, methods);
    }

    return { paths, definitionsByName, definitionsByRoute, methodsByRoute };
}

function isPathParameter(segment: string): boolean {
    return segment.startsWith("{") && segment.endsWith("}");
}

function isMatchingPathTemplate(pathname: string, template: string): boolean {
    const actualSegments = pathname.split("/");
    const templateSegments = template.split("/");
    return (
        actualSegments.length === templateSegments.length &&
        templateSegments.every((segment, index) => isPathParameter(segment) || segment === actualSegments[index])
    );
}

function matchingOpenApiPath(pathname: string, paths: GeneratedOpenApiPaths): string | undefined {
    if (Object.hasOwn(paths, pathname)) return pathname;
    return Object.keys(paths).find((template) => isMatchingPathTemplate(pathname, template));
}

function operationRouteBase(template: string): string {
    const segments = template.split("/");
    while (segments.length > 1 && isPathParameter(segments.at(-1) ?? "")) segments.pop();
    return segments.join("/") || "/";
}

function operationFromTemplate(template: string): string {
    return (
        operationRouteBase(template)
            .split("/")
            .findLast((segment) => segment.length > 0) ?? "index"
    );
}

function isReadOnlyHttpMethod(method: string): boolean {
    return method === "GET" || method === "HEAD";
}

function operationPolicyFields(definition: CanonicalOperationDefinition | undefined): Pick<OperationPolicy, "requiredRole" | "maxRequestBodyBytes"> {
    return {
        requiredRole: definition?.metadata?.requiredRole,
        maxRequestBodyBytes: definition?.metadata?.maxRequestBodyBytes
    };
}

function httpOperationPolicy(catalog: CanonicalOperationCatalog, routePath: string, method: string, fullPath: string): OperationPolicy {
    const template = matchingOpenApiPath(routePath, catalog.paths);
    if (!template) {
        return {
            operation: operationFromPath(fullPath),
            mutation: !isReadOnlyHttpMethod(method),
            requiredRole: undefined,
            maxRequestBodyBytes: undefined,
            knownPath: false,
            isMethodSupported: false
        };
    }

    const isMethodSupported = Object.hasOwn(catalog.paths[template] ?? {}, method.toLowerCase());
    const definition = catalog.definitionsByRoute.get(operationRouteBase(template));
    if (!isMethodSupported) {
        return {
            operation: operationFromTemplate(template),
            mutation: false,
            ...operationPolicyFields(definition),
            knownPath: true,
            isMethodSupported: false
        };
    }

    return {
        operation: operationFromTemplate(template),
        mutation: !isReadOnlyHttpMethod(method) && definition?.metadata?.readOnly !== true,
        ...operationPolicyFields(definition),
        knownPath: true,
        isMethodSupported: true
    };
}

function allowedHttpMethods(catalog: CanonicalOperationCatalog, routePath: string): string[] {
    const template = matchingOpenApiPath(routePath, catalog.paths);
    if (!template) return [];
    return Object.keys(catalog.paths[template] ?? {})
        .filter((method) => HTTP_METHOD_NAMES.has(method))
        .map((method) => method.toUpperCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mcpOperationPolicy(catalog: CanonicalOperationCatalog, method: string, body: Record<string, unknown> | undefined): OperationPolicy {
    if (method !== "POST") {
        return {
            operation: "mcp",
            mutation: false,
            requiredRole: undefined,
            maxRequestBodyBytes: undefined,
            knownPath: true,
            isMethodSupported: false
        };
    }
    if (!body) {
        return {
            operation: "mcp",
            mutation: true,
            requiredRole: undefined,
            maxRequestBodyBytes: undefined,
            knownPath: true,
            isMethodSupported: false
        };
    }
    if (body.method !== "tools/call") {
        return {
            operation: "mcp",
            mutation: false,
            requiredRole: undefined,
            maxRequestBodyBytes: undefined,
            knownPath: true,
            isMethodSupported: true
        };
    }

    const parameters = isRecord(body.params) ? body.params : undefined;
    const requestedName = typeof parameters?.name === "string" ? parameters.name : undefined;
    const definition = requestedName ? catalog.definitionsByName.get(requestedName) : undefined;
    const routeMethod = definition ? [...(catalog.methodsByRoute.get(definition.route) ?? [])][0] : undefined;
    const operation = definition ? requestedName : undefined;
    return {
        operation: operation ?? "mcp",
        mutation: routeMethod === undefined ? true : !isReadOnlyHttpMethod(routeMethod.toUpperCase()) && definition?.metadata?.readOnly !== true,
        ...operationPolicyFields(definition),
        knownPath: true,
        isMethodSupported: true
    };
}

const AGENT_ENABLEMENT_ERROR_STATUS = new Map<string, number>([
    ["autodev_control_api_unknown_agent", 404],
    ["autodev_control_api_agent_alias_unavailable", 409],
    ["autodev_control_api_agent_enablement_conflict", 409],
    ["autodev_control_api_persistence_failed", 500]
]);
const PROVIDER_ROUTING_ERROR_STATUS = new Map<string, number>([
    ["autodev_control_api_bad_body", 400],
    ["autodev_control_api_unknown_provider", 404],
    ["autodev_control_api_unknown_agent_role", 404],
    ["autodev_control_api_provider_disabled", 409],
    ["autodev_control_api_provider_cannot_delegate", 409],
    ["autodev_control_api_persistence_failed", 500],
    ["autodev_control_api_provider_routing_sync_failed", 503]
]);
const HTTP_STATUS_BY_OPERATION_ERROR = new Map<string, number>([
    ...GITHUB_CONTROL_ERROR_STATUS,
    ...AGENT_ENABLEMENT_ERROR_STATUS,
    ...PROVIDER_ROUTING_ERROR_STATUS,
    ["autodev_task_lookup_unavailable", 503],
    ["autodev_chatgpt_lookup_store_unavailable", 503],
    ["autodev_chatgpt_aliases_unavailable", 503],
    ["autodev_chatgpt_verification_unavailable", 503],
    ["autodev_chatgpt_verification_failed", 409],
    ["autodev_control_api_forbidden", 403],
    ["autodev_control_mcp_revision_conflict", 409],
    ["autodev_control_mcp_invalid_declaration", 400],
    ["autodev_control_mcp_apply_failed", 503],
    ["autodev_control_mcp_gateway_reconcile_failed", 503],
    ["autodev_external_workspace_invalid_input", 400],
    ["autodev_external_workspace_workspace_refused", 400],
    ["autodev_external_workspace_already_bound", 409],
    ["autodev_external_workspace_revision_mismatch", 409],
    ["autodev_external_workspace_capacity_exceeded", 409],
    ["autodev_external_workspace_gateway_uninstalled", 503],
    ["autodev_external_workspace_store_unreadable", 503],
    ["autodev_external_workspace_admissions_unavailable", 503],
    ["autodev_control_workspace_revision_conflict", 409],
    ["autodev_control_workspace_unknown", 404],
    ["autodev_control_workspace_invalid_update", 400],
    ["autodev_chatgpt_goals_unavailable", 503],
    ["autodev_control_evaluations_unavailable", 503],
    ["autodev_control_qualification_unavailable", 503],
    ["autodev_control_api_unknown_prompt", 404],
    ["autodev_control_api_unknown_prompt_version", 404],
    ["autodev_control_api_prompt_command_source_not_read", 503],
    ["autodev_control_api_prompt_role_source_not_read", 503],
    ["autodev_control_api_prompt_version_source_not_read", 503],
    ["autodev_control_skill_not_found", 404],
    ["autodev_control_skill_source_invalid", 409],
    ["autodev_control_skill_source_unavailable", 503],
    ["autodev_chatgpt_goal_conflict", 409],
    ["autodev_chatgpt_goal_not_found", 404],
    ["autodev_chatgpt_goal_action_invalid", 400]
]);

const EXTERNAL_WORKSPACE_MUTATION_OPERATIONS = new Set(["admit-external-workspace", "revoke-external-workspace"]);
const WORKSPACE_CATALOG_MUTATION_OPERATION = "update-workspace-catalog-entry";

interface OperationHttpOutcome {
    readonly status: number;
    readonly errorCode?: string;
}

async function operationHttpOutcome(result: Response): Promise<OperationHttpOutcome> {
    if (!result.headers.get("content-type")?.includes("application/json")) return { status: result.status };
    try {
        const payload: unknown = await result.clone().json();
        const error = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
        const errorCode = typeof error?.code === "string" ? error.code : undefined;
        const status = errorCode && result.status >= 500 ? (HTTP_STATUS_BY_OPERATION_ERROR.get(errorCode) ?? result.status) : result.status;
        return { status, ...(errorCode !== undefined && { errorCode }) };
    } catch {
        return { status: result.status };
    }
}

function hasRequestBody(request: IncomingMessage): boolean {
    return (
        request.headers["content-length"] !== undefined ||
        request.headers["transfer-encoding"] !== undefined ||
        request.headers["content-type"] !== undefined
    );
}

interface OperationAdmission {
    readonly method: string;
    readonly routePath: string;
    readonly isMcpRoute: boolean;
    readonly catalog: CanonicalOperationCatalog;
    readonly policy: OperationPolicy;
    readonly body: Record<string, unknown> | undefined;
}

type BodyHandlingResult = { readonly kind: "continue"; readonly body: Record<string, unknown> | undefined } | { readonly kind: "handled" };

function isControlOperationsPath(pathname: string): boolean {
    return pathname === CONTROL_API_OPERATIONS_PATH || pathname.startsWith(CONTROL_API_OPERATIONS_PATH + "/");
}

async function parseMcpRequestBody(
    request: IncomingMessage,
    response: ServerResponse,
    actor: AutoDevelopmentOperationActor,
    audit: AutoDevelopmentOperationsRouteOptions["audit"],
    method: string,
    isMcpRoute: boolean
): Promise<BodyHandlingResult> {
    const shouldParseMcpBody = isMcpRoute && method === "POST" && hasRequestBody(request);
    if (!shouldParseMcpBody) return { kind: "continue", body: undefined };

    const parsed = await readControlApiJsonObject(request);
    if (parsed.ok) return { kind: "continue", body: parsed.body };

    if (actor.role === "viewer") {
        audit?.({ actor, operation: "mcp", outcome: "denied" });
        sendOperationError(response, 403, "autodev_control_api_forbidden", "An operator role is required to run this operation.");
    } else {
        sendOperationError(response, parsed.status, parsed.code, parsed.message);
    }
    return { kind: "handled" };
}

type OperationAdmissionResult = { readonly kind: "ready"; readonly admission: OperationAdmission } | { readonly kind: "handled" };

async function prepareOperationAdmission(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: AutoDevelopmentOperationActor,
    options: AutoDevelopmentOperationsRouteOptions
): Promise<OperationAdmissionResult> {
    const method = request.method ?? "GET";
    const routePath = pathname.slice(CONTROL_API_OPERATIONS_PATH.length) || "/";
    const isMcpRoute = routePath === "/mcp";
    const catalog = canonicalOperationCatalog(options.cli);
    const bodyResult = await parseMcpRequestBody(request, response, actor, options.audit, method, isMcpRoute);
    if (bodyResult.kind === "handled") return { kind: "handled" };

    const policy = isMcpRoute ? mcpOperationPolicy(catalog, method, bodyResult.body) : httpOperationPolicy(catalog, routePath, method, pathname);
    return {
        kind: "ready",
        admission: {
            method,
            routePath,
            isMcpRoute,
            catalog,
            policy,
            body: bodyResult.body
        }
    };
}

function shouldRejectUnsupportedMethod(response: ServerResponse, admission: OperationAdmission): boolean {
    const isMethodUnsupported = admission.isMcpRoute
        ? admission.method !== "POST"
        : admission.policy.knownPath && !admission.policy.isMethodSupported;
    if (!isMethodUnsupported) return false;

    const allowed = admission.isMcpRoute ? "POST" : allowedHttpMethods(admission.catalog, admission.routePath).join(", ");
    if (allowed) response.setHeader("allow", allowed);
    sendOperationError(response, 405, "autodev_control_api_method_not_allowed", "The request method is not supported for this operation.");
    return true;
}

function shouldRejectViewerMutation(
    response: ServerResponse,
    actor: AutoDevelopmentOperationActor,
    policy: OperationPolicy,
    audit: AutoDevelopmentOperationsRouteOptions["audit"]
): boolean {
    const operatorRequired = policy.requiredRole === "operator";
    if (actor.role !== "viewer" || (!operatorRequired && !policy.mutation)) return false;
    const resource = operationAuditResource(policy.operation, undefined);
    audit?.({
        actor,
        operation: policy.operation,
        outcome: "denied",
        ...(resource !== null && { resource }),
        ...(operatorRequired && { reason: "operator_required" })
    });
    sendOperationError(response, 403, "autodev_control_api_forbidden", "An operator role is required to run this operation.");
    return true;
}

async function parseOperationRequestBody(
    request: IncomingMessage,
    response: ServerResponse,
    admission: OperationAdmission,
    actor: AutoDevelopmentOperationActor,
    options: AutoDevelopmentOperationsRouteOptions
): Promise<BodyHandlingResult> {
    const bodyLimit = admission.policy.maxRequestBodyBytes;
    const shouldParseBody =
        admission.body === undefined &&
        admission.method !== "GET" &&
        admission.method !== "HEAD" &&
        (hasRequestBody(request) || bodyLimit !== undefined) &&
        (!admission.policy.knownPath || admission.policy.isMethodSupported);
    if (!shouldParseBody) return { kind: "continue", body: admission.body };

    const parsed = await readControlApiJsonObject(request, bodyLimit);
    if (parsed.ok) return { kind: "continue", body: parsed.body };
    if (admission.policy.mutation && admission.policy.requiredRole === "operator") {
        const resource = operationAuditResource(admission.policy.operation, undefined);
        options.audit?.({
            actor,
            operation: admission.policy.operation,
            outcome: "error",
            reason: parsed.code,
            ...(resource !== null && { resource })
        });
    }
    sendOperationError(response, parsed.status, parsed.code, parsed.message);
    return { kind: "handled" };
}

function forwardedOperationHeaders(request: IncomingMessage, body: Record<string, unknown> | undefined): Headers {
    const headers = new Headers();
    for (const name of ["accept", "mcp-protocol-version", "mcp-session-id", "last-event-id"]) {
        const value = request.headers[name];
        if (Array.isArray(value)) headers.set(name, value.join(", "));
        else if (typeof value === "string") headers.set(name, value);
    }
    if (body !== undefined) headers.set("content-type", "application/json");
    return headers;
}

function createForwardedOperationRequest(
    request: IncomingMessage,
    method: string,
    routePath: string,
    body: Record<string, unknown> | undefined,
    signal: AbortSignal
): Request {
    const requestUrl = new URL(request.url ?? routePath, "http://127.0.0.1");
    return new Request(new URL(routePath + requestUrl.search, "http://127.0.0.1"), {
        method,
        headers: forwardedOperationHeaders(request, body),
        signal,
        ...(body !== undefined && { body: JSON.stringify(body) })
    });
}

async function writeOperationResponse(response: ServerResponse, result: Response, status: number, signal: AbortSignal): Promise<void> {
    const headers = Object.fromEntries(result.headers.entries());
    headers["cache-control"] = "no-store";
    headers.vary = CONTROL_VARY_HEADER;
    response.writeHead(status, headers);
    if (result.body) {
        await result.body.pipeTo(Writable.toWeb(response), { signal });
        return;
    }
    response.end();
}

function auditMutation(
    options: AutoDevelopmentOperationsRouteOptions,
    actor: AutoDevelopmentOperationActor,
    policy: OperationPolicy,
    outcome: AutoDevelopmentOperationAudit["outcome"],
    reason?: string,
    workspaceId?: string,
    resource?: string
): void {
    if (policy.mutation) {
        options.audit?.({
            actor,
            operation: policy.operation,
            outcome,
            ...(policy.operation === WORKSPACE_CATALOG_MUTATION_OPERATION && workspaceId !== undefined && { workspaceId }),
            ...(resource !== undefined && { resource }),
            ...(reason !== undefined && { reason })
        });
    }
}

/**
Return a GitHub mutation resource parsed from its canonical input schema.
When input is absent or invalid, keep the audit under the stable GitHub
family without trusting raw request data.
*/
function operationAuditResource(operation: string, body: Record<string, unknown> | undefined): string | null {
    if (operation === GITHUB_CONTROL_OPERATION_NAMES.workflowEnablement) {
        const parsed = controlApiGithubWorkflowEnablementUpdateOptionsSchema.safeParse(body);
        return parsed.success ? githubWorkflowAuditResource(parsed.data.workflowId) : GITHUB_CONTROL_AUDIT_RESOURCE;
    }
    if (operation === GITHUB_CONTROL_OPERATION_NAMES.managedJobEnablement) {
        const parsed = controlApiGithubManagedJobUpdateOptionsSchema.safeParse(body);
        return parsed.success ? githubManagedJobAuditResource(parsed.data.jobId) : GITHUB_CONTROL_AUDIT_RESOURCE;
    }
    if (operation === CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME) {
        const parsed = controlApiMcpServerPatchOperationOptionsSchema.safeParse(body);
        return parsed.success ? mcpServerMutationAuditResource(parsed.data.name) : MCP_SERVER_MUTATION_AUDIT_RESOURCE;
    }
    if (operation === CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME) {
        const parsed = controlApiAgentEnablementUpdateRoleSchema.safeParse(body?.role);
        return parsed.success ? agentAuditResource(parsed.data.trim().toLowerCase()) : AGENT_ENABLEMENT_AUDIT_RESOURCE;
    }
    if (operation === PROVIDER_ROUTING_OPERATION_NAME) {
        const parsed = providerRoutingUpdateSchema.safeParse(body);
        if (!parsed.success) return CONTROL_API_PROVIDERS_PATH;
        const suffix = parsed.data.scope
            ? "/roles/" + encodeURIComponent(parsed.data.scope)
            : parsed.data.agentRole
              ? "/agents/" + encodeURIComponent(parsed.data.agentRole)
              : "";
        return CONTROL_API_PROVIDERS_PATH + "/" + encodeURIComponent(parsed.data.provider) + suffix;
    }
    return null;
}

/**
Whether the operation already recorded the outcome of this request.

The GitHub operations record their own outcome, because only the operation
knows the confirmed state and the compare-and-swap conflict it hit. The
gateway still records what the operation never saw: a rejected request body
or a transport failure.
*/
function didOperationRecordItsOwnOutcome(operation: string, status: number, errorCode: string | undefined): boolean {
    if (operation === PROVIDER_ROUTING_OPERATION_NAME) {
        if (status < 400) return true;
        return errorCode !== undefined && PROVIDER_ROUTING_ERROR_STATUS.has(errorCode);
    }
    if (operation === CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME) {
        return status < 400 || (errorCode !== undefined && HTTP_STATUS_BY_OPERATION_ERROR.has(errorCode));
    }
    if (operation === CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME) {
        return status < 400 || (errorCode !== undefined && AGENT_ENABLEMENT_ERROR_STATUS.has(errorCode));
    }
    if (!GITHUB_CONTROL_MUTATION_OPERATIONS.has(operation)) return false;
    if (status < 400) return true;
    return errorCode !== undefined && GITHUB_CONTROL_ERROR_STATUS.has(errorCode);
}
function operationAuditFailureReason(operation: string, status: number, errorCode: string | undefined): string | null {
    if (status < 400) return null;
    if (operation === WORKSPACE_CATALOG_MUTATION_OPERATION) {
        if (errorCode === "autodev_control_workspace_revision_conflict") return "revision_conflict";
        if (errorCode === "autodev_control_workspace_unknown") return "unknown_workspace";
        if (errorCode === "autodev_control_workspace_invalid_update" || errorCode === "VALIDATION_ERROR") return "invalid_update";
        return "workspace_update_failed";
    }
    if (EXTERNAL_WORKSPACE_MUTATION_OPERATIONS.has(operation)) {
        if (errorCode?.startsWith("autodev_external_workspace_")) return errorCode.slice("autodev_external_workspace_".length);
        return status === 400 ? "invalid_body" : "admission_apply_failed";
    }
    if (operation === PROVIDER_ROUTING_OPERATION_NAME) {
        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
        return errorCode === "VALIDATION_ERROR" || status === 400 ? "invalid_body" : "provider_routing_update_failed";
    }
    if (operation === CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME) {
        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
        if (errorCode === "VALIDATION_ERROR") return "invalid_body";
        if (errorCode === "autodev_control_mcp_revision_conflict") return "revision_conflict";
        if (errorCode === "autodev_control_mcp_invalid_declaration") return "invalid_declaration";
        if (errorCode === "autodev_control_mcp_apply_failed") return "projection_apply_failed";
        if (errorCode === "autodev_control_mcp_gateway_reconcile_failed") return "gateway_reconcile_failed";
        return "mcp_mutation_failed";
    }
    if (operation === CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME) {
        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
        if (errorCode === "VALIDATION_ERROR" || status === 400) return "invalid_body";
        if (errorCode === "autodev_control_api_unknown_agent") return "unknown_agent";
        if (errorCode === "autodev_control_api_agent_alias_unavailable") return "agent_alias_unavailable";
        if (errorCode === "autodev_control_api_agent_enablement_conflict") return "revision_conflict";
        if (errorCode === "autodev_control_api_persistence_failed") return "persistence_failed";
        return "agent_enablement_failed";
    }
    if (GITHUB_CONTROL_MUTATION_OPERATIONS.has(operation)) {
        return errorCode === "VALIDATION_ERROR" ? "invalid_body" : "github_mutation_failed";
    }
    return null;
}

function operationTransportFailureReason(operation: string): string | null {
    if (operation === CONTROL_API_AGENT_ENABLEMENT_UPDATE_OPERATION_NAME) return "agent_enablement_failed";
    if (operation === WORKSPACE_CATALOG_MUTATION_OPERATION) return "workspace_update_failed";
    if (EXTERNAL_WORKSPACE_MUTATION_OPERATIONS.has(operation)) return "admission_apply_failed";
    if (operation === PROVIDER_ROUTING_OPERATION_NAME) return "provider_routing_update_failed";
    if (operation === CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME) return "mcp_mutation_failed";
    if (GITHUB_CONTROL_MUTATION_OPERATIONS.has(operation)) return "github_mutation_failed";
    return null;
}

function destroyResponseIfOpen(response: ServerResponse): void {
    if (!response.destroyed && !response.writableEnded) response.destroy();
}

function sendOperationFailure(response: ServerResponse, signal: AbortSignal): void {
    if (signal.aborted || response.headersSent) {
        destroyResponseIfOpen(response);
        return;
    }
    sendOperationError(response, 500, "autodev_control_api_operation_failed", "The AutoDev operation could not be completed.");
}

async function forwardOperationRequest(
    request: IncomingMessage,
    response: ServerResponse,
    actor: AutoDevelopmentOperationActor,
    options: AutoDevelopmentOperationsRouteOptions,
    admission: OperationAdmission,
    body: Record<string, unknown> | undefined
): Promise<void> {
    const abortController = new AbortController();
    const abortOnRequest = () => abortController.abort();
    const abortOnResponseClose = () => {
        if (!response.writableEnded) abortController.abort();
    };
    request.once("aborted", abortOnRequest);
    response.once("close", abortOnResponseClose);
    if (request.aborted) abortController.abort();

    try {
        const forwardedRequest = createForwardedOperationRequest(request, admission.method, admission.routePath, body, abortController.signal);
        const result = await options.fetch(forwardedRequest);
        if (abortController.signal.aborted) {
            auditMutation(
                options,
                actor,
                admission.policy,
                "error",
                undefined,
                undefined,
                operationAuditResource(admission.policy.operation, body) ?? undefined
            );
            destroyResponseIfOpen(response);
            return;
        }

        const { status, errorCode } = await operationHttpOutcome(result);
        await writeOperationResponse(response, result, status, abortController.signal);
        if (didOperationRecordItsOwnOutcome(admission.policy.operation, status, errorCode)) {
            return;
        }
        const reason = operationAuditFailureReason(admission.policy.operation, status, errorCode);
        auditMutation(
            options,
            actor,
            admission.policy,
            status < 400 ? "ok" : "error",
            reason ?? undefined,
            typeof body?.workspaceId === "string" ? body.workspaceId : undefined,
            operationAuditResource(admission.policy.operation, body) ?? undefined
        );
    } catch {
        auditMutation(
            options,
            actor,
            admission.policy,
            "error",
            operationTransportFailureReason(admission.policy.operation) ?? undefined,
            typeof body?.workspaceId === "string" ? body.workspaceId : undefined,
            operationAuditResource(admission.policy.operation, body) ?? undefined
        );
        sendOperationFailure(response, abortController.signal);
    } finally {
        request.removeListener("aborted", abortOnRequest);
        response.removeListener("close", abortOnResponseClose);
    }
}

/**
Route an authenticated Control API request through Incur's generated HTTP
surface. The dispatcher has already authenticated the actor; this adapter
adds the Console's viewer/operator boundary, then delegates path parsing,
schema validation and execution to the canonical Incur definitions.
*/
export async function didHandleAutoDevelopmentOperationsRequest(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: AutoDevelopmentOperationActor,
    options: AutoDevelopmentOperationsRouteOptions
): Promise<boolean> {
    if (!isControlOperationsPath(pathname)) return false;

    const admissionResult = await prepareOperationAdmission(request, response, pathname, actor, options);
    if (admissionResult.kind === "handled") return true;
    const admission = admissionResult.admission;
    if (shouldRejectUnsupportedMethod(response, admission) || shouldRejectViewerMutation(response, actor, admission.policy, options.audit))
        return true;

    const bodyResult = await parseOperationRequestBody(request, response, admission, actor, options);
    if (bodyResult.kind === "handled") return true;
    await forwardOperationRequest(request, response, actor, options, admission, bodyResult.body);
    return true;
}
