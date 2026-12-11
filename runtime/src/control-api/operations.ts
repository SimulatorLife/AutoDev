import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";

import { Cli as IncurCli, Mcp as IncurMcp, Openapi as IncurOpenapi } from "incur";

import { errorBody, sendJson } from "../router/proxy.ts";
import { readControlApiJsonObject } from "./json-request-body.ts";

export const CONTROL_API_OPERATIONS_PATH = "/control/operations";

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

interface CanonicalOperationCatalog {
    readonly paths: GeneratedOpenApiPaths;
    readonly toolsByName: ReadonlyMap<string, IncurMcp.ToolEntry>;
    readonly toolsByRoute: ReadonlyMap<string, IncurMcp.ToolEntry>;
}

interface OperationPolicy {
    readonly operation: string;
    readonly mutation: boolean;
    readonly knownPath: boolean;
    readonly isMethodSupported: boolean;
}

function commandRoute(segments: string[]): string {
    return segments.length === 0 ? "/" : `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
}

/**
Build the gateway's authorization view from Incur's generated HTTP methods
and MCP tool annotations. The command identity links Incur's two generated
surfaces, including operations that customize their MCP tool name.
*/
function canonicalOperationCatalog(cli: IncurCli.Cli): CanonicalOperationCatalog {
    type IncurCommandEntry = Record<string, unknown>;
    const commands = IncurCli.toCommands.get(cli);
    if (!commands) return { paths: {}, toolsByName: new Map(), toolsByRoute: new Map() };

    const tools = IncurMcp.collectTools(commands, []);
    const toolsByCommand = new Map<unknown, IncurMcp.ToolEntry>();
    const toolsByName = new Map<string, IncurMcp.ToolEntry>();
    const toolsByRoute = new Map<string, IncurMcp.ToolEntry>();
    for (const tool of tools) {
        toolsByCommand.set(tool.command, tool);
        toolsByName.set(tool.name, tool);
    }

    const addCommand = (entry: IncurCommandEntry, segments: string[]): void => {
        const tool = toolsByCommand.get(entry);
        if (tool) toolsByRoute.set(commandRoute(segments), tool);
    };

    const visitCommands = (entries: ReadonlyMap<string, unknown>, prefix: string[]): void => {
        for (const [name, value] of entries) {
            if (!value || typeof value !== "object") continue;
            const entry = value as IncurCommandEntry;
            if (entry.mcp === false || "_alias" in entry || "_fetch" in entry) continue;

            const segments = [...prefix, ...name.split(COMMAND_NAME_SEPARATOR).filter(Boolean)];
            if (entry._group === true) {
                if (entry.root && typeof entry.root === "object") addCommand(entry.root as IncurCommandEntry, segments);
                if (entry.commands instanceof Map) visitCommands(entry.commands as ReadonlyMap<string, unknown>, segments);
            } else {
                addCommand(entry, segments);
            }
        }
    };

    visitCommands(commands, []);
    const specification = IncurOpenapi.fromCli(cli);
    return {
        paths: (specification.paths ?? {}) as GeneratedOpenApiPaths,
        toolsByName,
        toolsByRoute
    };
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

function httpOperationPolicy(catalog: CanonicalOperationCatalog, routePath: string, method: string, fullPath: string): OperationPolicy {
    const template = matchingOpenApiPath(routePath, catalog.paths);
    if (!template) {
        return {
            operation: operationFromPath(fullPath),
            mutation: method !== "GET" && method !== "HEAD",
            knownPath: false,
            isMethodSupported: false
        };
    }

    const isMethodSupported = Object.hasOwn(catalog.paths[template] ?? {}, method.toLowerCase());
    if (!isMethodSupported) {
        return {
            operation: operationFromTemplate(template),
            mutation: false,
            knownPath: true,
            isMethodSupported: false
        };
    }

    const tool = catalog.toolsByRoute.get(operationRouteBase(template));
    return {
        operation: operationFromTemplate(template),
        mutation: tool?.annotations?.readOnlyHint !== true,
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
        return { operation: "mcp", mutation: false, knownPath: true, isMethodSupported: false };
    }
    if (!body) {
        return { operation: "mcp", mutation: true, knownPath: true, isMethodSupported: false };
    }
    if (body.method !== "tools/call") {
        return { operation: "mcp", mutation: false, knownPath: true, isMethodSupported: true };
    }

    const parameters = isRecord(body.params) ? body.params : undefined;
    const requestedName = typeof parameters?.name === "string" ? parameters.name : undefined;
    const tool = requestedName ? catalog.toolsByName.get(requestedName) : undefined;
    const isHiddenOperatorMutation = requestedName !== undefined && OPERATOR_ONLY_MUTATION_OPERATIONS.has(requestedName);
    return {
        operation: tool?.name ?? (isHiddenOperatorMutation ? requestedName : "mcp"),
        mutation: tool?.annotations?.readOnlyHint !== true,
        knownPath: true,
        isMethodSupported: true
    };
}

const HTTP_STATUS_BY_OPERATION_ERROR = new Map<string, number>([
    ["autodev_task_lookup_unavailable", 503],
    ["autodev_chatgpt_lookup_store_unavailable", 503],
    ["autodev_chatgpt_aliases_unavailable", 503],
    ["autodev_chatgpt_verification_unavailable", 503],
    ["autodev_chatgpt_verification_failed", 409],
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
    ["autodev_control_workspace_invalid_update", 400]
]);

const EXTERNAL_WORKSPACE_MUTATION_OPERATIONS = new Set(["admit-external-workspace", "revoke-external-workspace"]);
const WORKSPACE_CATALOG_MUTATION_OPERATION = "update-workspace-catalog-entry";
const OPERATOR_ONLY_MUTATION_OPERATIONS = new Set([
    ...EXTERNAL_WORKSPACE_MUTATION_OPERATIONS,
    "begin-chatgpt-conversation-verification",
    WORKSPACE_CATALOG_MUTATION_OPERATION
]);

function operationRequestBodyLimit(operation: string): number | undefined {
    if (EXTERNAL_WORKSPACE_MUTATION_OPERATIONS.has(operation)) return 32_768;
    if (operation === "begin-chatgpt-conversation-verification") return 8192;
    return undefined;
}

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
    if (!policy.mutation || actor.role !== "viewer") return false;
    audit?.({
        actor,
        operation: policy.operation,
        outcome: "denied",
        ...(OPERATOR_ONLY_MUTATION_OPERATIONS.has(policy.operation) && { reason: "operator_required" })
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
    const bodyLimit = operationRequestBodyLimit(admission.policy.operation);
    const shouldParseBody =
        admission.body === undefined &&
        admission.method !== "GET" &&
        admission.method !== "HEAD" &&
        (hasRequestBody(request) || bodyLimit !== undefined) &&
        (!admission.policy.knownPath || admission.policy.isMethodSupported);
    if (!shouldParseBody) return { kind: "continue", body: admission.body };

    const parsed = await readControlApiJsonObject(request, bodyLimit);
    if (parsed.ok) return { kind: "continue", body: parsed.body };
    if (admission.policy.mutation && OPERATOR_ONLY_MUTATION_OPERATIONS.has(admission.policy.operation)) {
        options.audit?.({ actor, operation: admission.policy.operation, outcome: "error", reason: parsed.code });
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
    workspaceId?: string
): void {
    if (policy.mutation) {
        options.audit?.({
            actor,
            operation: policy.operation,
            outcome,
            ...(policy.operation === WORKSPACE_CATALOG_MUTATION_OPERATION && workspaceId !== undefined && { workspaceId }),
            ...(reason !== undefined && { reason })
        });
    }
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
            auditMutation(options, actor, admission.policy, "error", undefined, typeof body?.workspaceId === "string" ? body.workspaceId : undefined);
            destroyResponseIfOpen(response);
            return;
        }

        const { status, errorCode } = await operationHttpOutcome(result);
        await writeOperationResponse(response, result, status, abortController.signal);
        const reason =
            WORKSPACE_CATALOG_MUTATION_OPERATION === admission.policy.operation && status >= 400
                ? errorCode === "autodev_control_workspace_revision_conflict"
                    ? "revision_conflict"
                    : errorCode === "autodev_control_workspace_unknown"
                        ? "unknown_workspace"
                        : errorCode === "autodev_control_workspace_invalid_update" || errorCode === "VALIDATION_ERROR"
                            ? "invalid_update"
                            : "workspace_update_failed"
                : EXTERNAL_WORKSPACE_MUTATION_OPERATIONS.has(admission.policy.operation) && status >= 400
                    ? errorCode?.startsWith("autodev_external_workspace_")
                        ? errorCode.slice("autodev_external_workspace_".length)
                        : status === 400
                            ? "invalid_body"
                            : "admission_apply_failed"
                    : undefined;
        auditMutation(options, actor, admission.policy, status < 400 ? "ok" : "error", reason, typeof body?.workspaceId === "string" ? body.workspaceId : undefined);
    } catch {
        auditMutation(
            options,
            actor,
            admission.policy,
            "error",
            WORKSPACE_CATALOG_MUTATION_OPERATION === admission.policy.operation
                ? "workspace_update_failed"
                : EXTERNAL_WORKSPACE_MUTATION_OPERATIONS.has(admission.policy.operation)
                    ? "admission_apply_failed"
                    : undefined,
            typeof body?.workspaceId === "string" ? body.workspaceId : undefined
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
