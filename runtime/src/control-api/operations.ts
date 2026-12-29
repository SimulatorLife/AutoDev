import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";

import { type Span, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { CONTROL_API_OPERATIONS_PATH, type ControlApiActor, isRecord, type OperationHistoryEntry } from "@simulatorlife/autodev-core";
import { Cli as IncurCli, Mcp as IncurMcp, Openapi as IncurOpenapi, type z as IncurZod } from "incur";

import { AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA, type AutoDevelopmentOperationPolicyMetadata } from "../operations/policy-metadata.ts";
import { errorBody, sendJson } from "../router/proxy.ts";
import { routerTelemetryTracer } from "../router/telemetry.ts";
import { readControlApiJsonObject } from "./json-request-body.ts";
import { PLAYTEST_PROCESS_SESSION_HEADER } from "./playtesting-session-context.ts";

type AutoDevelopmentOperationsFetch = (request: Request) => Response | Promise<Response>;

/**
The actor identity the operations gateway reads.

Core owns the Control API actor contract, so the gateway names the narrower
slice it needs instead of restating the actor, role and host-admin fields.
*/
export type AutoDevelopmentOperationActor = Pick<ControlApiActor, "actor" | "role" | "hostAdmin">;

interface AutoDevelopmentOperationAudit {
    readonly actor: AutoDevelopmentOperationActor;
    readonly operation: string;
    readonly action?: string;
    readonly outcome: OperationHistoryEntry["outcome"];
    readonly changes?: Record<string, unknown> | null;
    readonly workspaceId?: string;
    readonly resource?: string;
    readonly reason?: string;
}

export interface AutoDevelopmentOperationsRouteOptions {
    readonly cli: IncurCli.Cli;
    readonly fetch: AutoDevelopmentOperationsFetch;
    readonly audit?: (record: AutoDevelopmentOperationAudit) => void;
    readonly forwardTrustedPlaytestingSession?: boolean;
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
    readonly httpErrorStatuses?: AutoDevelopmentOperationPolicyMetadata["httpErrorStatuses"];
    readonly audit?: AutoDevelopmentOperationPolicyMetadata["audit"];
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
        const schema = entry.options ?? entry.args;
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

function operationPolicyFields(
    definition: CanonicalOperationDefinition | undefined
): Pick<OperationPolicy, "requiredRole" | "maxRequestBodyBytes" | "httpErrorStatuses" | "audit"> {
    return {
        requiredRole: definition?.metadata?.requiredRole,
        maxRequestBodyBytes: definition?.metadata?.maxRequestBodyBytes,
        httpErrorStatuses: definition?.metadata?.httpErrorStatuses,
        audit: definition?.metadata?.audit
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
        mutation: routeMethod === undefined || (!isReadOnlyHttpMethod(routeMethod.toUpperCase()) && definition?.metadata?.readOnly !== true),
        ...operationPolicyFields(definition),
        knownPath: true,
        isMethodSupported: true
    };
}

const HTTP_STATUS_BY_OPERATION_ERROR = new Map<string, number>([
    // Playtesting session-context refusals, raised by every Playtesting
    // operation before it reads anything.
    ["autodev_control_playtesting_invalid_request", 400],
    ["autodev_control_playtesting_invalid_session", 400],
    ["autodev_control_playtesting_session_required", 401],
    ["autodev_control_playtesting_forbidden", 403],
    ["autodev_control_playtesting_workspace_not_found", 404],
    ["autodev_control_playtesting_workspace_catalog_unavailable", 503],
    ["autodev_task_lookup_unavailable", 503],
    ["autodev_chatgpt_lookup_store_unavailable", 503],
    ["autodev_chatgpt_aliases_unavailable", 503],
    ["autodev_control_api_forbidden", 403],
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

interface OperationHttpOutcome {
    readonly status: number;
    readonly errorCode?: string;
    readonly output?: unknown;
}

async function operationHttpOutcome(result: Response, policy: OperationPolicy): Promise<OperationHttpOutcome> {
    if (!result.headers.get("content-type")?.includes("application/json")) return { status: result.status };
    try {
        const payload: unknown = await result.clone().json();
        const error = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
        const errorCode = typeof error?.code === "string" ? error.code : undefined;
        const policyStatus = errorCode === undefined ? undefined : policy.httpErrorStatuses?.[errorCode];
        const status =
            policyStatus ?? (errorCode && result.status >= 500 ? (HTTP_STATUS_BY_OPERATION_ERROR.get(errorCode) ?? result.status) : result.status);
        const output = status < 400 && isRecord(payload) && Object.hasOwn(payload, "data") ? payload.data : undefined;
        return { status, ...(errorCode !== undefined && { errorCode }), ...(output !== undefined && { output }) };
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

function mcpOperationInputBytes(body: Record<string, unknown>): number {
    const parameters = isRecord(body.params) ? body.params : undefined;
    if (!parameters || !Object.hasOwn(parameters, "arguments") || parameters.arguments === undefined) return 0;
    return Buffer.byteLength(JSON.stringify(parameters.arguments), "utf8");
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

    const parsed = await readControlApiJsonObject(request, response);
    if (parsed.ok) return { kind: "continue", body: parsed.body };

    if (actor.role === "viewer" && actor.hostAdmin !== true) {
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
    const isHostAdminRequired = policy.requiredRole === "host-admin";
    const isOperatorRequired = policy.requiredRole === "operator";
    const isMissingRequiredRole = isHostAdminRequired ? actor.hostAdmin !== true : isOperatorRequired && actor.role !== "operator";
    const viewerMutationDenied = actor.role === "viewer" && policy.mutation && (!isHostAdminRequired || actor.hostAdmin !== true);
    if (!isMissingRequiredRole && !viewerMutationDenied) return false;
    const auditPolicy = policy.audit;
    const resource = operationAuditResource(policy, undefined);
    const workspaceId = auditPolicy?.workspaceId?.(undefined);
    const action = typeof auditPolicy?.action === "function" ? auditPolicy.action(undefined) : auditPolicy?.action;
    const changes = typeof auditPolicy?.changes === "function" ? auditPolicy.changes(undefined) : auditPolicy?.changes;
    audit?.({
        actor,
        operation: policy.operation,
        ...(action !== undefined && { action }),
        outcome: "denied",
        ...(changes !== undefined && { changes }),
        ...(workspaceId !== undefined && { workspaceId }),
        ...(resource !== null && { resource }),
        ...(isMissingRequiredRole && {
            reason:
                auditPolicy?.failureReason?.(
                    403,
                    isHostAdminRequired ? "autodev_control_api_host_admin_required" : "autodev_control_api_forbidden"
                ) ?? (isHostAdminRequired ? "host_admin_required" : "operator_required")
        })
    });
    if (isHostAdminRequired && actor.hostAdmin !== true) {
        sendOperationError(response, 403, "autodev_control_api_host_admin_required", "A host-admin capability is required to run this operation.");
    } else {
        sendOperationError(response, 403, "autodev_control_api_forbidden", "An operator role is required to run this operation.");
    }
    return true;
}

function rejectOperationBodyError(
    response: ServerResponse,
    admission: OperationAdmission,
    actor: AutoDevelopmentOperationActor,
    options: AutoDevelopmentOperationsRouteOptions,
    status: number,
    code: string,
    message: string
): BodyHandlingResult {
    if (admission.policy.mutation && (admission.policy.requiredRole === "operator" || admission.policy.requiredRole === "host-admin")) {
        auditMutation(options, actor, admission.policy, "error", code);
    }
    sendOperationError(response, status, code, message);
    return { kind: "handled" };
}

async function parseOperationRequestBody(
    request: IncomingMessage,
    response: ServerResponse,
    admission: OperationAdmission,
    actor: AutoDevelopmentOperationActor,
    options: AutoDevelopmentOperationsRouteOptions
): Promise<BodyHandlingResult> {
    const bodyLimit = admission.policy.maxRequestBodyBytes;
    if (admission.body !== undefined) {
        if (bodyLimit !== undefined) {
            if (!Number.isSafeInteger(bodyLimit) || bodyLimit < 1) {
                throw new TypeError("Control API body bound must be a positive integer.");
            }
            if (mcpOperationInputBytes(admission.body) > bodyLimit) {
                return rejectOperationBodyError(
                    response,
                    admission,
                    actor,
                    options,
                    413,
                    "autodev_control_api_payload_too_large",
                    `Control API body exceeds ${bodyLimit} bytes.`
                );
            }
        }
        return { kind: "continue", body: admission.body };
    }

    const shouldParseBody =
        admission.method !== "GET" &&
        admission.method !== "HEAD" &&
        (hasRequestBody(request) || bodyLimit !== undefined) &&
        (!admission.policy.knownPath || admission.policy.isMethodSupported);
    if (!shouldParseBody) return { kind: "continue", body: admission.body };

    const parsed = await readControlApiJsonObject(request, response, bodyLimit);
    if (parsed.ok) return { kind: "continue", body: parsed.body };
    return rejectOperationBodyError(response, admission, actor, options, parsed.status, parsed.code, parsed.message);
}

function forwardedOperationHeaders(
    request: IncomingMessage,
    body: Record<string, unknown> | undefined,
    shouldForwardTrustedPlaytestingSession: boolean,
    isMcpRoute: boolean
): Headers {
    const headers = new Headers();
    const forwardedHeaders = ["accept", "mcp-protocol-version", "mcp-session-id", "last-event-id"];
    if (shouldForwardTrustedPlaytestingSession) forwardedHeaders.push(PLAYTEST_PROCESS_SESSION_HEADER);
    for (const name of forwardedHeaders) {
        const value = request.headers[name];
        if (Array.isArray(value)) headers.set(name, value.join(", "));
        else if (typeof value === "string") headers.set(name, value);
    }
    if (body !== undefined) headers.set("content-type", "application/json");
    if (isMcpRoute && body !== undefined && typeof body.method === "string") {
        headers.set("mcp-method", body.method);
        const parameters = isRecord(body.params) ? body.params : undefined;
        if (body.method === "tools/call" && typeof parameters?.name === "string") headers.set("mcp-name", parameters.name);
    }
    return headers;
}

function createForwardedOperationRequest(
    request: IncomingMessage,
    method: string,
    routePath: string,
    body: Record<string, unknown> | undefined,
    signal: AbortSignal,
    shouldForwardTrustedPlaytestingSession: boolean
): Request {
    const requestUrl = new URL(request.url ?? routePath, "http://127.0.0.1");
    return new Request(new URL(routePath + requestUrl.search, "http://127.0.0.1"), {
        method,
        headers: forwardedOperationHeaders(request, body, shouldForwardTrustedPlaytestingSession, routePath === "/mcp"),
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

function operationAuditResource(policy: OperationPolicy, body: Record<string, unknown> | undefined): string | null {
    return policy.audit?.resource?.(body) ?? null;
}

function auditMutation(
    options: AutoDevelopmentOperationsRouteOptions,
    actor: AutoDevelopmentOperationActor,
    policy: OperationPolicy,
    outcome: AutoDevelopmentOperationAudit["outcome"],
    reason?: string,
    body?: Record<string, unknown>,
    output?: unknown
): void {
    if (!policy.mutation) return;
    const auditPolicy = policy.audit;
    const resource = operationAuditResource(policy, body);
    const workspaceId = auditPolicy?.workspaceId?.(body);
    const action = typeof auditPolicy?.action === "function" ? auditPolicy.action(body) : auditPolicy?.action;
    const changes = typeof auditPolicy?.changes === "function" ? auditPolicy.changes(body, output) : auditPolicy?.changes;
    options.audit?.({
        actor,
        operation: policy.operation,
        ...(action !== undefined && { action }),
        outcome,
        ...(changes !== undefined && { changes }),
        ...(workspaceId !== undefined && { workspaceId }),
        ...(resource !== null && { resource }),
        ...(reason !== undefined && { reason })
    });
}

/**
Whether the canonical operation handler recorded this result itself. The
operation policy supplies the errors its handler owns; the gateway still
records failures the handler never observed, such as invalid transport input.
*/
function didOperationRecordItsOwnOutcome(status: number, errorCode: string | undefined, policy: OperationPolicy): boolean {
    return policy.audit?.recordsOutcome?.(status, errorCode) === true;
}

function operationAuditFailureReason(policy: OperationPolicy, status: number, errorCode: string | undefined): string | null {
    if (status < 400) return null;
    return policy.audit?.failureReason?.(status, errorCode) ?? null;
}

function operationTransportFailureReason(policy: OperationPolicy): string | null {
    return policy.audit?.transportFailureReason ?? null;
}

function destroyResponseIfOpen(response: ServerResponse): void {
    if (!response.destroyed && !response.writableEnded) response.destroy();
}

function startOperationSpan(actor: AutoDevelopmentOperationActor, policy: OperationPolicy, isMcpRoute: boolean): Span | null {
    try {
        return routerTelemetryTracer().startSpan("autodev.control.operation", {
            kind: SpanKind.SERVER,
            attributes: {
                "autodev.control.operation": policy.operation,
                "autodev.control.actor_role": actor.role,
                "autodev.control.actor_host_admin": actor.hostAdmin === true,
                "autodev.control.transport": isMcpRoute ? "mcp" : "http"
            }
        });
    } catch {
        return null;
    }
}

function endOperationSpan(span: Span | null, outcome: "ok" | "error" | "cancelled", status?: number): void {
    if (!span) return;
    try {
        span.setAttribute("autodev.control.outcome", outcome);
        if (status !== undefined) span.setAttribute("http.response.status_code", status);
        span.setStatus(
            outcome === "ok"
                ? { code: SpanStatusCode.OK }
                : { code: SpanStatusCode.ERROR, message: outcome === "cancelled" ? "client disconnected" : "operation failed" }
        );
        span.end();
    } catch {
        // Telemetry must never change the outcome of a control operation.
    }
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
    const span = startOperationSpan(actor, admission.policy, admission.isMcpRoute);
    let spanOutcome: "ok" | "error" | "cancelled" = "error";
    let responseStatus: number | undefined;

    try {
        const forwardedRequest = createForwardedOperationRequest(
            request,
            admission.method,
            admission.routePath,
            body,
            abortController.signal,
            options.forwardTrustedPlaytestingSession === true
        );
        const result = await options.fetch(forwardedRequest);
        if (abortController.signal.aborted) {
            spanOutcome = "cancelled";
            auditMutation(options, actor, admission.policy, "error", undefined, body);
            destroyResponseIfOpen(response);
            return;
        }

        const { status, errorCode, output } = await operationHttpOutcome(result, admission.policy);
        responseStatus = status;
        spanOutcome = status < 400 ? "ok" : "error";
        await writeOperationResponse(response, result, status, abortController.signal);
        if (abortController.signal.aborted) {
            spanOutcome = "cancelled";
            responseStatus = undefined;
        }
        if (didOperationRecordItsOwnOutcome(status, errorCode, admission.policy)) {
            return;
        }
        const reason = operationAuditFailureReason(admission.policy, status, errorCode);
        auditMutation(options, actor, admission.policy, status < 400 ? "ok" : "error", reason ?? undefined, body, status < 400 ? output : undefined);
    } catch {
        spanOutcome = abortController.signal.aborted ? "cancelled" : "error";
        responseStatus = undefined;
        auditMutation(options, actor, admission.policy, "error", operationTransportFailureReason(admission.policy) ?? undefined, body);
        sendOperationFailure(response, abortController.signal);
    } finally {
        endOperationSpan(span, spanOutcome, responseStatus);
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
