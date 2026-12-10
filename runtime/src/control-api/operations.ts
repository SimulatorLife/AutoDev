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
}

export interface AutoDevelopmentOperationsRouteOptions {
    readonly cli: IncurCli.Cli<any, any, any, any>;
    readonly fetch: AutoDevelopmentOperationsFetch;
    readonly audit?: (record: AutoDevelopmentOperationAudit) => void;
}

const CONTROL_VARY_HEADER = "Authorization, X-AutoDev-Actor";

function sendOperationError(response: ServerResponse, status: number, code: string, message: string): void {
    sendJson(response, status, errorBody(message, "autodev_control_api_error", { code }), {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
}

function operationFromPath(pathname: string): string {
    return pathname.slice(CONTROL_API_OPERATIONS_PATH.length).split("/").filter(Boolean).at(-1) ?? "index";
}

type IncurCommandEntry = Record<string, unknown>;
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
    readonly supportedMethod: boolean;
}

function commandRoute(segments: string[]): string {
    return segments.length === 0 ? "/" : `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
}

/**
Build the gateway's authorization view from Incur's generated HTTP methods
and MCP tool annotations. The command identity links Incur's two generated
surfaces, including operations that customize their MCP tool name.
*/
function canonicalOperationCatalog(cli: IncurCli.Cli<any, any, any, any>): CanonicalOperationCatalog {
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

            const segments = [...prefix, ...name.split(/\s+/).filter(Boolean)];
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

function matchesPathTemplate(pathname: string, template: string): boolean {
    const actualSegments = pathname.split("/");
    const templateSegments = template.split("/");
    return (
        actualSegments.length === templateSegments.length &&
        templateSegments.every((segment, index) => isPathParameter(segment) || segment === actualSegments[index])
    );
}

function matchingOpenApiPath(pathname: string, paths: GeneratedOpenApiPaths): string | undefined {
    if (Object.hasOwn(paths, pathname)) return pathname;
    return Object.keys(paths).find((template) => matchesPathTemplate(pathname, template));
}

function operationRouteBase(template: string): string {
    const segments = template.split("/");
    while (segments.length > 1 && isPathParameter(segments.at(-1) ?? "")) segments.pop();
    return segments.join("/") || "/";
}

function operationFromTemplate(template: string): string {
    return operationRouteBase(template).split("/").filter(Boolean).at(-1) ?? "index";
}

function httpOperationPolicy(
    catalog: CanonicalOperationCatalog,
    routePath: string,
    method: string,
    fullPath: string
): OperationPolicy {
    const template = matchingOpenApiPath(routePath, catalog.paths);
    if (!template) {
        return {
            operation: operationFromPath(fullPath),
            mutation: method !== "GET" && method !== "HEAD",
            knownPath: false,
            supportedMethod: false
        };
    }

    const supportedMethod = Object.hasOwn(catalog.paths[template] ?? {}, method.toLowerCase());
    if (!supportedMethod) {
        return {
            operation: operationFromTemplate(template),
            mutation: false,
            knownPath: true,
            supportedMethod: false
        };
    }

    const tool = catalog.toolsByRoute.get(operationRouteBase(template));
    return {
        operation: operationFromTemplate(template),
        mutation: tool?.annotations?.readOnlyHint !== true,
        knownPath: true,
        supportedMethod: true
    };
}

function allowedHttpMethods(catalog: CanonicalOperationCatalog, routePath: string): string[] {
    const template = matchingOpenApiPath(routePath, catalog.paths);
    if (!template) return [];
    const methodNames = new Set(["delete", "get", "head", "options", "patch", "post", "put", "trace"]);
    return Object.keys(catalog.paths[template] ?? {})
        .filter((method) => methodNames.has(method))
        .map((method) => method.toUpperCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mcpOperationPolicy(
    catalog: CanonicalOperationCatalog,
    method: string,
    body: Record<string, unknown> | undefined
): OperationPolicy {
    if (method !== "POST") {
        return { operation: "mcp", mutation: false, knownPath: true, supportedMethod: false };
    }
    if (!body) {
        return { operation: "mcp", mutation: true, knownPath: true, supportedMethod: false };
    }
    if (body.method !== "tools/call") {
        return { operation: "mcp", mutation: false, knownPath: true, supportedMethod: true };
    }

    const parameters = isRecord(body.params) ? body.params : undefined;
    const requestedName = typeof parameters?.name === "string" ? parameters.name : undefined;
    const tool = requestedName ? catalog.toolsByName.get(requestedName) : undefined;
    return {
        operation: tool?.name ?? "mcp",
        mutation: tool?.annotations?.readOnlyHint !== true,
        knownPath: true,
        supportedMethod: true
    };
}

const HTTP_STATUS_BY_OPERATION_ERROR = new Map<string, number>([
    ["autodev_task_lookup_unavailable", 503],
    ["autodev_chatgpt_lookup_store_unavailable", 503]
]);

/**
Incur keeps operation error codes and messages canonical in its JSON body.
The Control API retains its established temporary-unavailability status for
these two lookup failures without changing that body.
*/
async function operationHttpStatus(result: Response): Promise<number> {
    if (result.status !== 500 || !result.headers.get("content-type")?.includes("application/json")) return result.status;
    try {
        const payload: unknown = await result.clone().json();
        const error = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
        const code = typeof error?.code === "string" ? error.code : undefined;
        return code ? (HTTP_STATUS_BY_OPERATION_ERROR.get(code) ?? result.status) : result.status;
    } catch {
        return result.status;
    }
}

function hasRequestBody(request: IncomingMessage): boolean {
    return (
        request.headers["content-length"] !== undefined ||
        request.headers["transfer-encoding"] !== undefined ||
        request.headers["content-type"] !== undefined
    );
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
    if (pathname !== CONTROL_API_OPERATIONS_PATH && !pathname.startsWith(CONTROL_API_OPERATIONS_PATH + "/")) return false;

    const method = request.method ?? "GET";
    const routePath = pathname.slice(CONTROL_API_OPERATIONS_PATH.length) || "/";
    const catalog = canonicalOperationCatalog(options.cli);
    let body: Record<string, unknown> | undefined;
    const isMcpRoute = routePath === "/mcp";
    const mcpBodyNeedsParsing = isMcpRoute && method === "POST" && hasRequestBody(request);

    if (mcpBodyNeedsParsing) {
        const parsed = await readControlApiJsonObject(request);
        if (!parsed.ok) {
            if (actor.role !== "operator") {
                options.audit?.({ actor, operation: "mcp", outcome: "denied" });
                sendOperationError(response, 403, "autodev_control_api_forbidden", "An operator role is required to run this operation.");
            } else {
                sendOperationError(response, parsed.status, parsed.code, parsed.message);
            }
            return true;
        }
        body = parsed.body;
    }

    const policy = isMcpRoute
        ? mcpOperationPolicy(catalog, method, body)
        : httpOperationPolicy(catalog, routePath, method, pathname);
    const { mutation, operation } = policy;

    if ((isMcpRoute && method !== "POST") || (!isMcpRoute && policy.knownPath && !policy.supportedMethod)) {
        const allowed = isMcpRoute ? "POST" : allowedHttpMethods(catalog, routePath).join(", ");
        if (allowed) response.setHeader("allow", allowed);
        sendOperationError(response, 405, "autodev_control_api_method_not_allowed", "The request method is not supported for this operation.");
        return true;
    }

    if (mutation && actor.role !== "operator") {
        options.audit?.({ actor, operation, outcome: "denied" });
        sendOperationError(response, 403, "autodev_control_api_forbidden", "An operator role is required to run this operation.");
        return true;
    }

    if (
        body === undefined &&
        method !== "GET" &&
        method !== "HEAD" &&
        hasRequestBody(request) &&
        (!policy.knownPath || policy.supportedMethod)
    ) {
        const parsed = await readControlApiJsonObject(request);
        if (!parsed.ok) {
            sendOperationError(response, parsed.status, parsed.code, parsed.message);
            return true;
        }
        body = parsed.body;
    }

    const abortController = new AbortController();
    const abortOnRequest = () => abortController.abort();
    const abortOnResponseClose = () => {
        if (!response.writableEnded) abortController.abort();
    };
    request.once("aborted", abortOnRequest);
    response.once("close", abortOnResponseClose);
    if (request.aborted) abortController.abort();

    try {
        const requestUrl = new URL(request.url ?? pathname, "http://127.0.0.1");
        const forwardedHeaders = new Headers();
        for (const name of ["accept", "mcp-protocol-version", "mcp-session-id", "last-event-id"]) {
            const value = request.headers[name];
            if (Array.isArray(value)) forwardedHeaders.set(name, value.join(", "));
            else if (typeof value === "string") forwardedHeaders.set(name, value);
        }
        if (body !== undefined) forwardedHeaders.set("content-type", "application/json");

        const forwardedRequest = new Request(new URL(routePath + requestUrl.search, "http://127.0.0.1"), {
            method,
            headers: forwardedHeaders,
            signal: abortController.signal,
            ...(body !== undefined && { body: JSON.stringify(body) })
        });
        const result = await options.fetch(forwardedRequest);
        const status = abortController.signal.aborted ? result.status : await operationHttpStatus(result);
        if (abortController.signal.aborted) {
            if (mutation) options.audit?.({ actor, operation, outcome: "error" });
            if (!response.destroyed && !response.writableEnded) response.destroy();
            return true;
        }

        const headers = Object.fromEntries(result.headers.entries());
        headers["cache-control"] = "no-store";
        headers.vary = CONTROL_VARY_HEADER;
        response.writeHead(status, headers);
        if (result.body) {
            await result.body.pipeTo(Writable.toWeb(response), { signal: abortController.signal });
        } else {
            response.end();
        }
        if (mutation) {
            options.audit?.({ actor, operation, outcome: status < 400 ? "ok" : "error" });
        }
    } catch {
        if (mutation) options.audit?.({ actor, operation, outcome: "error" });
        if (abortController.signal.aborted || response.headersSent) {
            if (!response.destroyed && !response.writableEnded) response.destroy();
        } else {
            sendOperationError(response, 500, "autodev_control_api_operation_failed", "The AutoDev operation could not be completed.");
        }
    } finally {
        request.removeListener("aborted", abortOnRequest);
        response.removeListener("close", abortOnResponseClose);
    }
    return true;
}
