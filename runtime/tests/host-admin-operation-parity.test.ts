import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CONTROL_API_OPERATIONS_PATH, LOCAL_CONTROL_API_ACTOR } from "@simulatorlife/autodev-core";
import { Cli, Mcp, Openapi, Schema, type z } from "incur";

import { createAutoDevelopmentRootCli } from "../src/cli/root.ts";
import { getOperationHistory, resetOperationHistoryForTests } from "../src/control-api/operation-audit.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { createAutoDevelopmentControlCli } from "../src/operations/control-api.ts";
import { createHostAdminOperationsCli } from "../src/operations/host/index.ts";
import { AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA } from "../src/operations/policy-metadata.ts";
import { coordinatorJournalDirectory } from "../src/router/xacpx-journal.ts";
import { compareStrings } from "../src/shared/sorting.ts";
import { errorCode, makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";

const SCHEMA_KEY_COLLATOR = new Intl.Collator("en");

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVICE_TOKEN = "h".repeat(64);
const HOST_ADMIN_ACTOR = "host-admin";
const MCP_PROTOCOL_VERSION = "2026-07-28";
const MCP_CLIENT_METADATA = {
    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "autodev-host-admin-tests", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {}
};
const HTTP_METHODS = new Set(["delete", "get", "head", "options", "patch", "post", "put", "trace"]);

type ActorAllowlist = {
    readonly viewers?: string;
    readonly operators?: string;
    readonly hostAdmins?: string;
};

async function withControlApiActors<T>(run: () => Promise<T>, actors: ActorAllowlist = {}): Promise<T> {
    const previous = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS,
        hostAdmins: process.env.AUTODEV_CONTROL_HOST_ADMINS
    };
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_VIEWERS = actors.viewers ?? "viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = actors.operators ?? "operator";
    process.env.AUTODEV_CONTROL_HOST_ADMINS = actors.hostAdmins ?? "";
    try {
        return await run();
    } finally {
        if (previous.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previous.token;
        if (previous.viewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previous.viewers;
        if (previous.operators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previous.operators;
        if (previous.hostAdmins === undefined) delete process.env.AUTODEV_CONTROL_HOST_ADMINS;
        else process.env.AUTODEV_CONTROL_HOST_ADMINS = previous.hostAdmins;
    }
}

function commandEntries(
    commands: ReadonlyMap<string, unknown>,
    prefix: string[] = []
): Array<{ readonly path: string; readonly entry: Record<string, unknown> }> {
    const entries: Array<{ readonly path: string; readonly entry: Record<string, unknown> }> = [];
    for (const [name, value] of commands) {
        if (!value || typeof value !== "object") continue;
        const entry = value as Record<string, unknown>;
        if ("_alias" in entry || "_fetch" in entry) continue;
        const path = [...prefix, name].join(" ");
        if (entry._group === true) {
            if (entry.root && typeof entry.root === "object") entries.push({ path, entry: entry.root as Record<string, unknown> });
            if (entry.commands instanceof Map) entries.push(...commandEntries(entry.commands as ReadonlyMap<string, unknown>, [...prefix, name]));
        } else {
            entries.push({ path, entry });
        }
    }
    return entries;
}

function rootCommands(cli: Cli.Cli) {
    const commands = Cli.toCommands.get(cli);
    assert.ok(commands);
    return commands;
}

function hostGroupCommands(cli: Cli.Cli): ReadonlyMap<string, unknown> {
    const host = rootCommands(cli).get("host");
    assert.ok(host && typeof host === "object");
    const commands = (host as Record<string, unknown>).commands;
    assert.ok(commands instanceof Map);
    return commands as ReadonlyMap<string, unknown>;
}

function hostToolNames(cli: Cli.Cli): string[] {
    const commands = rootCommands(cli);
    const hostEntries = new Set(commandEntries(hostGroupCommands(cli)).map(({ entry }) => entry));
    return Mcp.collectTools(commands, [])
        .filter((tool) => hostEntries.has(tool.command as Record<string, unknown>))
        .map((tool) => tool.name)
        .toSorted(compareStrings);
}

function httpInventory(paths: Record<string, unknown>, prefix: string): string[] {
    return Object.entries(paths)
        .filter(([path]) => path.startsWith(prefix))
        .flatMap(([path, value]) => {
            assert.ok(typeof value === "object" && value !== null);
            return Object.keys(value)
                .filter((method) => HTTP_METHODS.has(method))
                .map((method) => `${method.toUpperCase()} ${path}`);
        })
        .toSorted(compareStrings);
}

const SCHEMA_METADATA_KEYS = new Set(["$schema", "$defs", "definitions"]);

function canonicalInputContract(entry: Record<string, unknown>): Record<string, unknown> {
    const properties: Record<string, unknown> = {};
    const required = new Set<string>();
    let isStrict = false;
    for (const input of [entry.args, entry.options]) {
        if (input === undefined) continue;
        const schema = Schema.toJsonSchema(input as z.ZodType, { io: "input" }) as Record<string, unknown>;
        if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
            Object.assign(properties, schema.properties);
        }
        if (Array.isArray(schema.required)) {
            for (const name of schema.required) if (typeof name === "string") required.add(name);
        }
        isStrict ||= schema.additionalProperties === false;
    }
    return {
        type: "object",
        properties,
        ...(required.size > 0 && { required: [...required].sort(compareStrings) }),
        ...(isStrict && { additionalProperties: false })
    };
}

function comparableJsonSchema(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(comparableJsonSchema);
    if (!value || typeof value !== "object") return value;
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !SCHEMA_METADATA_KEYS.has(key))
        .sort(([left], [right]) => SCHEMA_KEY_COLLATOR.compare(left, right));
    return Object.fromEntries(
        entries.map(([key, nested]) => [
            key,
            key === "required" && Array.isArray(nested)
                ? [...nested].toSorted((left, right) => SCHEMA_KEY_COLLATOR.compare(String(left), String(right)))
                : comparableJsonSchema(nested)
        ])
    );
}

function assertMcpOutputSchemaParity(canonicalSchema: Record<string, unknown>, toolSchema: Record<string, unknown>, operationPath: string): void {
    const canonical = comparableJsonSchema(canonicalSchema);
    const actual = comparableJsonSchema(toolSchema);
    assert.ok(canonical && typeof canonical === "object" && actual && typeof actual === "object");
    const canonicalRecord = canonical as Record<string, unknown>;
    const actualRecord = actual as Record<string, unknown>;
    if (canonicalRecord.type === undefined && actualRecord.type === "object") {
        const withoutRootType = { ...actualRecord };
        delete withoutRootType.type;
        assert.deepEqual(withoutRootType, canonicalRecord, `host operation ${operationPath} MCP output preserves its canonical composed schema`);
        return;
    }
    assert.deepEqual(actualRecord, canonicalRecord, `host operation ${operationPath} MCP output schema matches its canonical Zod definition`);
}

function commandContract(paths: Record<string, unknown>, path: string): Array<Record<string, unknown>> {
    const pathItem = paths[path];
    assert.ok(typeof pathItem === "object" && pathItem !== null, `OpenAPI defines ${path}`);
    return Object.entries(pathItem)
        .filter(([method]) => HTTP_METHODS.has(method))
        .map(([, operation]) => {
            assert.ok(typeof operation === "object" && operation !== null);
            const definition = operation as Record<string, unknown>;
            return {
                parameters: definition.parameters,
                requestBody: definition.requestBody,
                responses: definition.responses
            };
        });
}

function schemaProperties(schema: unknown): Record<string, unknown> {
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) return {};
    const properties = (schema as Record<string, unknown>).properties;
    return properties && typeof properties === "object" && !Array.isArray(properties) ? (properties as Record<string, unknown>) : {};
}

function schemaRequired(schema: unknown): Set<string> {
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) return new Set();
    const required = (schema as Record<string, unknown>).required;
    return new Set(Array.isArray(required) ? required.filter((name): name is string => typeof name === "string") : []);
}

interface OpenApiCommandSchemaContext {
    readonly commandPath: string;
    readonly entry: Record<string, unknown>;
    readonly argumentsProperties: Record<string, unknown>;
    readonly optionsSchema: Record<string, unknown> | undefined;
    readonly optionsProperties: Record<string, unknown>;
    readonly requiredOptions: Set<string>;
}

function assertOperationInputParity(
    operation: Record<string, unknown>,
    method: string,
    apiPath: string,
    context: OpenApiCommandSchemaContext,
    discoveredArguments: Set<string>
): void {
    const { commandPath, entry, argumentsProperties, optionsSchema, optionsProperties, requiredOptions } = context;
    assert.equal(operation.summary, entry.description, `host command ${commandPath} supplies the HTTP description`);

    const parameters = Array.isArray(operation.parameters)
        ? operation.parameters.filter((parameter): parameter is Record<string, unknown> => Boolean(parameter) && typeof parameter === "object")
        : [];
    const pathParameters = parameters.filter((parameter) => parameter.in === "path");
    const queryParameters = parameters.filter((parameter) => parameter.in === "query");
    const pathNames = Array.from(apiPath.matchAll(/\{([^}]+)\}/g), (match) => match[1]!);
    assert.deepEqual(
        pathParameters.map((parameter) => parameter.name),
        pathNames,
        `host command ${commandPath} path arguments match its OpenAPI route`
    );
    for (const parameter of pathParameters) {
        const name = parameter.name;
        assert.ok(typeof name === "string", `host command ${commandPath} exposes a named path parameter`);
        assert.ok(Object.hasOwn(argumentsProperties, name), `host command ${commandPath} defines path argument ${name}`);
        assert.equal(parameter.required, true, `host command ${commandPath} marks path argument ${name} required`);
        assert.deepEqual(
            comparableJsonSchema(parameter.schema),
            comparableJsonSchema(argumentsProperties[name]),
            `host command ${commandPath} preserves the Zod schema and default for path argument ${name}`
        );
        discoveredArguments.add(name);
    }

    const requestBody =
        operation.requestBody && typeof operation.requestBody === "object" ? (operation.requestBody as Record<string, unknown>) : undefined;

    if (method === "get" || method === "delete") {
        assert.equal(requestBody, undefined, `host command ${commandPath} exposes read options as query parameters`);
        assert.deepEqual(
            queryParameters.map((parameter) => String(parameter.name)).toSorted(compareStrings),
            Object.keys(optionsProperties).toSorted(compareStrings),
            `host command ${commandPath} exposes every option as a query parameter`
        );
        for (const parameter of queryParameters) {
            const name = parameter.name as string;
            assert.equal(Boolean(parameter.required), requiredOptions.has(name), `host command ${commandPath} preserves required option ${name}`);
            assert.deepEqual(
                comparableJsonSchema(parameter.schema),
                comparableJsonSchema(optionsProperties[name]),
                `host command ${commandPath} preserves the Zod schema and default for query option ${name}`
            );
        }
        return;
    }

    const bodyContent =
        requestBody?.content && typeof requestBody.content === "object"
            ? (requestBody.content as Record<string, unknown>)["application/json"]
            : undefined;
    const bodySchema =
        bodyContent && typeof bodyContent === "object" && "schema" in bodyContent ? (bodyContent as Record<string, unknown>).schema : undefined;

    assert.equal(queryParameters.length, 0, `host command ${commandPath} exposes write options in the request body`);
    if (optionsSchema === undefined) {
        assert.equal(bodySchema, undefined, `host command ${commandPath} has no request body without an options schema`);
        return;
    }
    assert.deepEqual(
        comparableJsonSchema(bodySchema),
        comparableJsonSchema(optionsSchema),
        `host command ${commandPath} preserves its complete Zod request body schema and defaults`
    );
    assert.equal(requestBody?.required, requiredOptions.size > 0, `host command ${commandPath} preserves request body requiredness`);
}

function assertOpenApiInputParity(
    entries: ReadonlyArray<{ readonly path: string; readonly entry: Record<string, unknown> }>,
    paths: Record<string, unknown>
): void {
    const matchedOperations = new Set<string>();

    for (const { path, entry } of entries) {
        const basePath = `/${path.split(/\s+/).map(encodeURIComponent).join("/")}`;
        const operations = Object.entries(paths).flatMap(([apiPath, pathItem]) => {
            if (apiPath !== basePath && !apiPath.startsWith(`${basePath}/{`)) return [];
            assert.ok(typeof pathItem === "object" && pathItem !== null, `OpenAPI defines a path item for host command ${path}`);
            return Object.entries(pathItem)
                .filter(([method]) => HTTP_METHODS.has(method))
                .map(([method, operation]) => {
                    assert.ok(typeof operation === "object" && operation !== null);
                    return { apiPath, method, operation: operation as Record<string, unknown> };
                });
        });
        assert.ok(operations.length > 0, `host command ${path} has an OpenAPI operation`);

        const argumentsSchema =
            entry.args === undefined ? undefined : (Schema.toJsonSchema(entry.args as z.ZodType, { io: "input" }) as Record<string, unknown>);
        const optionsSchema =
            entry.options === undefined ? undefined : (Schema.toJsonSchema(entry.options as z.ZodType, { io: "input" }) as Record<string, unknown>);
        const argumentsProperties = schemaProperties(argumentsSchema);
        const optionsProperties = schemaProperties(optionsSchema);
        const requiredArguments = schemaRequired(argumentsSchema);
        const requiredOptions = schemaRequired(optionsSchema);
        const discoveredArguments = new Set<string>();
        const context: OpenApiCommandSchemaContext = {
            commandPath: path,
            entry,
            argumentsProperties,
            optionsSchema,
            optionsProperties,
            requiredOptions
        };

        for (const { apiPath, method, operation } of operations) {
            const key = `${method.toUpperCase()} ${apiPath}`;
            assert.equal(matchedOperations.has(key), false, `only one host CLI command owns OpenAPI operation ${key}`);
            matchedOperations.add(key);
            assertOperationInputParity(operation, method, apiPath, context, discoveredArguments);
        }

        assert.deepEqual(
            [...discoveredArguments].toSorted(compareStrings),
            Object.keys(argumentsProperties).toSorted(compareStrings),
            `host command ${path} exposes every positional argument through its OpenAPI route variants`
        );
        assert.equal(
            [...requiredArguments].every((name) => discoveredArguments.has(name)),
            true,
            `host command ${path} exposes every required positional argument`
        );
    }

    assert.deepEqual(
        [...matchedOperations].toSorted(compareStrings),
        httpInventory(paths, "/"),
        "the OpenAPI HTTP inventory maps every operation to exactly one canonical host CLI definition"
    );
}

function mcpRequest(method: "tools/list" | "tools/call", parameters: Record<string, unknown>, id: number): Record<string, unknown> {
    return {
        jsonrpc: "2.0",
        id,
        method,
        params: { ...parameters, _meta: MCP_CLIENT_METADATA }
    };
}

async function controlRequest(actor: string, method: string, url: string, body?: Record<string, unknown>) {
    const request = makeRequest(method, url, body);
    Object.assign(request.headers, {
        authorization: `Bearer ${SERVICE_TOKEN}`,
        "x-autodev-actor": actor,
        accept: url.endsWith("/mcp") ? "application/json, text/event-stream" : "application/json",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION
    });
    const response = responseRecorder();
    const queryIndex = url.indexOf("?");
    const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex);
    await didHandleControlApiRequest(request, response, pathname, { repositoryRoot: REPOSITORY_ROOT });
    return response;
}

async function runRootOperation(argv: readonly string[]): Promise<unknown> {
    const cli = createAutoDevelopmentRootCli(process.env, REPOSITORY_ROOT);
    let exitCode = 0;
    let output = "";
    await cli.serve([...argv, "--json"], {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            output += chunk;
        }
    });
    assert.equal(exitCode, 0, output);
    const envelope = JSON.parse(output) as { readonly ok?: boolean; readonly data?: unknown };
    return envelope.ok === true && Object.hasOwn(envelope, "data") ? envelope.data : envelope;
}

async function runRootCheck(): Promise<unknown> {
    return runRootOperation(["check"]);
}

test("host workflows use one Incur contract across CLI, host-admin HTTP and host-admin MCP", async () => {
    resetOperationHistoryForTests();
    const hostCli = createHostAdminOperationsCli({ mcpVisible: true });
    const hostCommands = Cli.toCommands.get(hostCli);
    assert.ok(hostCommands);
    const hostEntries = commandEntries(hostCommands);
    assert.ok(hostEntries.length > 0);
    const playtestEntries = hostEntries.filter(({ path }) => path.startsWith("playtest "));
    assert.equal(playtestEntries.length, 3, "each host Playtest operation shares the canonical checkout parameter");
    for (const { path, entry } of playtestEntries) {
        const inputContract = canonicalInputContract(entry);
        const properties = inputContract.properties as Record<string, unknown>;
        const checkoutRoot = properties.checkoutRoot as Record<string, unknown> | undefined;
        assert.equal(checkoutRoot?.default, ".", `host operation ${path} has a portable current-directory default`);
    }
    const hostCliPaths = hostEntries.map(({ path }) => path).sort(compareStrings);
    const rootCliPaths = commandEntries(rootCommands(createAutoDevelopmentRootCli(process.env, REPOSITORY_ROOT)))
        .map(({ path }) => path)
        .sort(compareStrings);
    const serviceCliPaths = commandEntries(rootCommands(createAutoDevelopmentCli({ environment: process.env })))
        .map(({ path }) => `operations ${path}`)
        .sort(compareStrings);
    assert.deepEqual(
        rootCliPaths,
        [...hostCliPaths, ...serviceCliPaths].sort(compareStrings),
        "the executable CLI exposes the service and host Incur inventories exactly once"
    );

    for (const { path, entry } of hostEntries) {
        const schema = entry.options ?? entry.args;
        assert.ok(schema && typeof schema === "object", `host operation ${path} has one input schema`);
        const policy = AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.get(schema as never);
        assert.equal(policy?.requiredRole, "host-admin", `host operation ${path} carries the host-admin policy on its canonical input schema`);
        assert.equal(policy?.maxRequestBodyBytes, 32_768, `host operation ${path} has a bounded request body`);
        assert.equal(policy?.audit?.action, "host_admin_operation", `host operation ${path} carries its audit policy`);
    }

    const standalonePaths = (Openapi.fromCli(hostCli).paths ?? {}) as Record<string, unknown>;
    const controlCli = createAutoDevelopmentControlCli({ environment: {} });
    const controlPaths = (Openapi.fromCli(controlCli).paths ?? {}) as Record<string, unknown>;
    const prefixedStandalonePaths = Object.keys(standalonePaths)
        .map((path) => `/host${path === "/" ? "" : path}`)
        .toSorted(compareStrings);
    const mountedPaths = Object.keys(controlPaths)
        .filter((path) => path.startsWith("/host/"))
        .toSorted(compareStrings);
    assert.deepEqual(mountedPaths, prefixedStandalonePaths, "the Control API mounts every canonical host operation once");
    assert.deepEqual(
        httpInventory(standalonePaths, "/"),
        httpInventory(controlPaths, "/host/").map((entry) => entry.replace(" /host/", " /")),
        "host operation methods are generated from the same definitions"
    );
    assertOpenApiInputParity(hostEntries, standalonePaths);

    const visibleControlCli = createAutoDevelopmentControlCli({ environment: {}, hostAdminMcp: true });
    const hiddenControlCli = createAutoDevelopmentControlCli({ environment: {}, hostAdminMcp: false });
    const visibleHostTools = hostToolNames(visibleControlCli);
    const hiddenHostTools = hostToolNames(hiddenControlCli);
    const visibleHostEntries = commandEntries(hostGroupCommands(visibleControlCli));
    const visibleToolsByCommand = new Map(Mcp.collectTools(rootCommands(visibleControlCli), []).map((tool) => [tool.command, tool]));
    const expectedHostToolNames = visibleHostEntries
        .map(({ path, entry }) => {
            const tool = visibleToolsByCommand.get(entry);
            assert.ok(tool, `host operation ${path} has one canonical MCP tool name`);
            return tool.name;
        })
        .toSorted(compareStrings);
    assert.equal(new Set(expectedHostToolNames).size, visibleHostEntries.length, "every host operation has a distinct MCP tool name");
    assert.deepEqual(expectedHostToolNames, visibleHostTools, "the host MCP inventory is generated from every canonical host command");
    assert.equal(visibleHostTools.length, hostEntries.length, "every canonical host operation is a host-admin MCP tool");
    assert.deepEqual(hiddenHostTools, [], "the ordinary Control API MCP inventory does not contain host workflows");
    const workspaceTools = Mcp.collectTools(rootCommands(createAutoDevelopmentCli({ environment: {} })), []).map((tool) => tool.name);
    assert.equal(
        workspaceTools.some((name) => visibleHostTools.includes(name)),
        false,
        "the workspace-scoped MCP operation tree does not mount host workflows"
    );
    assert.deepEqual(
        workspaceTools.filter((name) => name.startsWith("host_")),
        [],
        "the workspace-scoped MCP operation tree does not expose the host-admin namespace"
    );

    for (const path of Object.keys(standalonePaths)) {
        const mountedPath = `/host${path === "/" ? "" : path}`;
        assert.deepEqual(
            commandContract(standalonePaths, path),
            commandContract(controlPaths, mountedPath),
            `HTTP input and output schemas for ${mountedPath} come from the canonical host command`
        );
    }

    const checkPath = mountedPaths.find((path) => path.endsWith("/check"));
    assert.ok(checkPath, "the host readiness check is exposed by OpenAPI");
    const hostCheck = hostToolNames(visibleControlCli).find((name) => name.includes("check"));
    assert.ok(hostCheck, "the host readiness check is exposed to the host-admin MCP actor");
    const cliData = await runRootCheck();

    await withControlApiActors(
        async () => {
            const operationUrl = `${CONTROL_API_OPERATIONS_PATH}${checkPath}`;
            const deniedHttp = await controlRequest("operator", "GET", operationUrl);
            assert.equal(deniedHttp.statusCode, 403);
            assert.equal(errorCode(deniedHttp), "autodev_control_api_host_admin_required");
            const deniedAudit = getOperationHistory().find(
                (entry) =>
                    entry.actor === "operator" &&
                    entry.action === "host_admin_operation" &&
                    entry.outcome === "denied" &&
                    entry.reason === "host_admin_required"
            );
            assert.ok(deniedAudit, "host-admin authorization denials are audited");
            assert.equal(deniedAudit.hostAdmin, false);

            const hiddenList = await controlRequest("operator", "POST", `${CONTROL_API_OPERATIONS_PATH}/mcp`, mcpRequest("tools/list", {}, 1));
            assert.equal(hiddenList.statusCode, 200, hiddenList.body);
            const hiddenNames = ((responseBody(hiddenList)?.result as { readonly tools?: readonly { readonly name: string }[] })?.tools ?? []).map(
                (tool) => tool.name
            );
            assert.equal(
                hiddenNames.some((name) => visibleHostTools.includes(name)),
                false
            );
            assert.deepEqual(
                hiddenNames.filter((name) => name.startsWith("host_")),
                [],
                "the ordinary Control API MCP inventory hides the complete host-admin namespace"
            );
        },
        { viewers: "viewer", operators: "operator" }
    );

    await withControlApiActors(
        async () => {
            const operationUrl = `${CONTROL_API_OPERATIONS_PATH}${checkPath}`;
            const localHostDenied = await controlRequest(LOCAL_CONTROL_API_ACTOR, "GET", operationUrl);
            assert.equal(localHostDenied.statusCode, 403);
            assert.equal(errorCode(localHostDenied), "autodev_control_api_host_admin_required");

            const localOperatorInputDenied = await controlRequest(
                LOCAL_CONTROL_API_ACTOR,
                "PATCH",
                `${CONTROL_API_OPERATIONS_PATH}/update-provider-routing`,
                { unexpected: true }
            );
            assert.equal(localOperatorInputDenied.statusCode, 400, "the single-user fallback retains operator access");
        },
        { viewers: "", operators: "", hostAdmins: "" }
    );

    await withControlApiActors(
        async () => {
            const openApi = await controlRequest("host-admin", "GET", `${CONTROL_API_OPERATIONS_PATH}/openapi.json`);
            assert.equal(openApi.statusCode, 200);
            const document = responseBody(openApi) as { readonly paths?: Record<string, unknown> };
            assert.ok(document.paths && Object.hasOwn(document.paths, checkPath), "the authenticated OpenAPI document includes host operations");
            assert.deepEqual(
                httpInventory(document.paths, "/host/"),
                httpInventory(controlPaths, "/host/"),
                "the authenticated OpenAPI document exposes the complete host operation inventory"
            );
            for (const path of Object.keys(standalonePaths)) {
                assert.deepEqual(
                    commandContract(document.paths, `/host${path === "/" ? "" : path}`),
                    commandContract(controlPaths, `/host${path === "/" ? "" : path}`),
                    `authenticated OpenAPI input and output schemas preserve host operation ${path}`
                );
            }

            const operationUrl = `${CONTROL_API_OPERATIONS_PATH}${checkPath}`;
            const httpResult = await controlRequest("host-admin", "GET", operationUrl);
            assert.equal(httpResult.statusCode, 200, httpResult.body);
            const httpData = responseBody(httpResult)?.data;

            const mcpList = await controlRequest("host-admin", "POST", `${CONTROL_API_OPERATIONS_PATH}/mcp`, mcpRequest("tools/list", {}, 2));
            assert.equal(mcpList.statusCode, 200, mcpList.body);
            const mcpTools =
                (
                    responseBody(mcpList)?.result as {
                        readonly tools?: readonly {
                            readonly name: string;
                            readonly inputSchema?: Record<string, unknown>;
                            readonly outputSchema?: Record<string, unknown>;
                        }[];
                    }
                )?.tools ?? [];
            const mcpToolsByName = new Map(mcpTools.map((tool) => [tool.name, tool]));
            assert.deepEqual(
                mcpTools
                    .map((tool) => tool.name)
                    .filter((name) => name.startsWith("host_"))
                    .toSorted(compareStrings),
                expectedHostToolNames,
                "the host-admin MCP transport exposes the complete canonical host operation inventory exactly once"
            );
            assert.ok(mcpTools.some((tool) => tool.name === hostCheck));

            for (const { path, entry } of visibleHostEntries) {
                const toolName = visibleToolsByCommand.get(entry)?.name;
                assert.ok(toolName, `host operation ${path} has one canonical MCP tool name`);
                const tool = mcpToolsByName.get(toolName);
                assert.ok(tool?.inputSchema, `host operation ${path} has a live MCP input schema`);
                assert.deepEqual(
                    comparableJsonSchema(tool.inputSchema),
                    comparableJsonSchema(canonicalInputContract(entry)),
                    `host operation ${path} MCP input schema matches its canonical Zod definition`
                );
                assert.ok(entry.output && typeof entry.output === "object", `host operation ${path} has a canonical output schema`);
                const canonicalOutput = Schema.toJsonSchema(entry.output as z.ZodType, { io: "output" });
                assert.ok(tool.outputSchema, `host operation ${path} has a live MCP output schema`);
                assertMcpOutputSchemaParity(canonicalOutput, tool.outputSchema, path);
            }

            const mcpCall = await controlRequest(
                "host-admin",
                "POST",
                `${CONTROL_API_OPERATIONS_PATH}/mcp`,
                mcpRequest("tools/call", { name: hostCheck, arguments: {} }, 3)
            );
            assert.equal(mcpCall.statusCode, 200, mcpCall.body);
            const result = responseBody(mcpCall)?.result as {
                readonly isError?: boolean;
                readonly content?: readonly { readonly type?: string; readonly text?: string }[];
            };
            assert.notEqual(result.isError, true, mcpCall.body);
            const toolText = result.content?.find((item) => item.type === "text")?.text;
            assert.ok(toolText);
            assert.deepEqual(JSON.parse(toolText), httpData, "host-admin MCP and HTTP execute the same canonical handler");
            assert.deepEqual(httpData, cliData, "the executable CLI and authenticated HTTP execute the same canonical handler");

            const leaseListCliData = await runRootOperation(["lease", "list"]);
            const leaseListPath = "/host/lease/list";
            const leaseListHttp = await controlRequest("host-admin", "GET", `${CONTROL_API_OPERATIONS_PATH}${leaseListPath}`);
            assert.equal(leaseListHttp.statusCode, 200, leaseListHttp.body);
            const leaseListHttpData = responseBody(leaseListHttp)?.data;
            const leaseListEntry = visibleHostEntries.find(({ path }) => path === "lease list");
            assert.ok(leaseListEntry, "the host-admin MCP definition includes the lease listing");
            const leaseListTool = visibleToolsByCommand.get(leaseListEntry.entry)?.name;
            assert.ok(leaseListTool);
            const leaseListMcp = await controlRequest(
                "host-admin",
                "POST",
                `${CONTROL_API_OPERATIONS_PATH}/mcp`,
                mcpRequest("tools/call", { name: leaseListTool, arguments: {} }, 6)
            );
            assert.equal(leaseListMcp.statusCode, 200, leaseListMcp.body);
            const leaseListResult = responseBody(leaseListMcp)?.result as {
                readonly isError?: boolean;
                readonly content?: readonly { readonly type?: string; readonly text?: string }[];
            };
            assert.notEqual(leaseListResult.isError, true, leaseListMcp.body);
            const leaseListText = leaseListResult.content?.find((item) => item.type === "text")?.text;
            assert.ok(leaseListText);
            assert.deepEqual(JSON.parse(leaseListText), leaseListHttpData, "host-admin MCP and HTTP execute the same lease listing");
            assert.deepEqual(leaseListHttpData, leaseListCliData, "the executable CLI and authenticated HTTP execute the same lease listing");

            const invalidHttp = await controlRequest("host-admin", "GET", `${operationUrl}?unexpected=true`);
            assert.equal(invalidHttp.statusCode, 400, "HTTP validates host input with the canonical strict Zod schema");

            const invalidMcp = await controlRequest(
                "host-admin",
                "POST",
                `${CONTROL_API_OPERATIONS_PATH}/mcp`,
                mcpRequest("tools/call", { name: hostCheck, arguments: { unexpected: true } }, 4)
            );
            assert.equal(invalidMcp.statusCode, 200);
            assert.equal((responseBody(invalidMcp)?.result as { readonly isError?: boolean })?.isError, true);

            const installPath = mountedPaths.find((path) => path.endsWith("/install"));
            assert.ok(installPath, "OpenAPI exposes the host installation operation");
            const oversizedBody = await controlRequest("host-admin", "POST", `${CONTROL_API_OPERATIONS_PATH}${installPath}`, {
                padding: "x".repeat(33_000)
            });
            assert.equal(oversizedBody.statusCode, 413, "host operations enforce their canonical request body limit");
            assert.equal(errorCode(oversizedBody), "autodev_control_api_payload_too_large");
            assert.ok(
                getOperationHistory().some(
                    (entry) =>
                        entry.actor === HOST_ADMIN_ACTOR &&
                        entry.action === "host_admin_operation" &&
                        entry.reason === "autodev_control_api_payload_too_large" &&
                        entry.outcome === "error"
                ),
                "host-admin request-bound failures are audited"
            );

            const deniedOperatorMutation = await controlRequest("host-admin", "PATCH", `${CONTROL_API_OPERATIONS_PATH}/update-provider-routing`, {
                provider: "codex",
                enabled: false
            });
            assert.equal(deniedOperatorMutation.statusCode, 403, "host-admin does not imply the operator role");

            const deniedLocalFallback = await controlRequest(LOCAL_CONTROL_API_ACTOR, "GET", operationUrl);
            assert.equal(deniedLocalFallback.statusCode, 403, "an explicit host-admin allowlist disables the single-user fallback");
        },
        { viewers: "", operators: "", hostAdmins: HOST_ADMIN_ACTOR }
    );
});

test("default host reads execute through CLI, host-admin HTTP, and MCP in an isolated Codex home", async () => {
    const isolatedCodexHome = mkdtempSync(nodePath.join(tmpdir(), "autodev-host-admin-read-parity-"));
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = isolatedCodexHome;

    try {
        mkdirSync(coordinatorJournalDirectory(isolatedCodexHome), { recursive: true });
        const controlCli = createAutoDevelopmentControlCli({ environment: {}, hostAdminMcp: true });
        const hostEntries = commandEntries(hostGroupCommands(controlCli));
        const toolsByCommand = new Map(Mcp.collectTools(rootCommands(controlCli), []).map((tool) => [tool.command, tool]));
        const paths = (Openapi.fromCli(controlCli).paths ?? {}) as Record<string, unknown>;

        const assertReadParity = async (commandPath: string, argv: readonly string[], id: number): Promise<void> => {
            const hostEntry = hostEntries.find(({ path }) => path === commandPath);
            assert.ok(hostEntry, `the host-admin Incur tree defines ${commandPath}`);
            const tool = toolsByCommand.get(hostEntry.entry);
            assert.ok(tool, `the host-admin MCP inventory defines ${commandPath}`);

            const httpPath = `/host/${commandPath.split(/\s+/).map(encodeURIComponent).join("/")}`;
            const pathItem = paths[httpPath];
            assert.ok(pathItem && typeof pathItem === "object", `OpenAPI defines ${httpPath}`);
            const method = Object.keys(pathItem).find((candidate) => HTTP_METHODS.has(candidate));
            assert.equal(method, "get", `host read ${commandPath} is exposed as HTTP GET`);

            const cliData = await runRootOperation(argv);
            const httpResult = await controlRequest(HOST_ADMIN_ACTOR, method.toUpperCase(), `${CONTROL_API_OPERATIONS_PATH}${httpPath}`);
            assert.equal(httpResult.statusCode, 200, httpResult.body);
            const httpData = responseBody(httpResult)?.data;

            const mcpResult = await controlRequest(
                HOST_ADMIN_ACTOR,
                "POST",
                `${CONTROL_API_OPERATIONS_PATH}/mcp`,
                mcpRequest("tools/call", { name: tool.name, arguments: {} }, id)
            );
            assert.equal(mcpResult.statusCode, 200, mcpResult.body);
            const result = responseBody(mcpResult)?.result as {
                readonly isError?: boolean;
                readonly content?: readonly { readonly type?: string; readonly text?: string }[];
            };
            assert.notEqual(result.isError, true, mcpResult.body);
            const resultText = result.content?.find((item) => item.type === "text")?.text;
            assert.ok(resultText);
            assert.deepEqual(JSON.parse(resultText), httpData, `${commandPath} MCP and HTTP execute the same defaulted handler`);
            assert.deepEqual(httpData, cliData, `${commandPath} CLI and authenticated HTTP execute the same defaulted handler`);
        };

        await withControlApiActors(
            async () => {
                await assertReadParity("xacpx list", ["xacpx", "list"], 10);
                await assertReadParity("gateway goal-tabs list", ["gateway", "goal-tabs", "list"], 11);
            },
            { viewers: "", operators: "", hostAdmins: HOST_ADMIN_ACTOR }
        );
    } finally {
        if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousCodexHome;
        rmSync(isolatedCodexHome, { recursive: true, force: true });
    }
});

test("host-admin path discovery executes one canonical handler through CLI, HTTP, and MCP", async () => {
    const scanRoot = mkdtempSync(nodePath.join(tmpdir(), "autodev-host-admin-discovery-"));
    const checkoutRoot = nodePath.join(scanRoot, "fixture-workspace");
    mkdirSync(checkoutRoot);
    writeFileSync(nodePath.join(checkoutRoot, "package.json"), JSON.stringify({ name: "host-admin-parity-fixture" }));

    try {
        const cliData = await runRootOperation(["workspaces", "discover", "--root", scanRoot]);
        const visibleControlCli = createAutoDevelopmentControlCli({ environment: {}, hostAdminMcp: true });
        const discoverTool = hostToolNames(visibleControlCli).find((name) => name.endsWith("discover"));
        assert.ok(discoverTool, "the host-admin MCP inventory contains workspace discovery");

        await withControlApiActors(
            async () => {
                const discoverPath = "/host/workspaces/discover";
                const discoverOperation = (Openapi.fromCli(visibleControlCli).paths ?? {})[discoverPath];
                assert.ok(discoverOperation && typeof discoverOperation === "object");
                const discoverMethod = Object.keys(discoverOperation).find((method) => HTTP_METHODS.has(method));
                assert.ok(discoverMethod, "OpenAPI exposes a method for workspace discovery");
                const operationUrl = `${CONTROL_API_OPERATIONS_PATH}${discoverPath}`;
                const httpResult = await controlRequest(
                    HOST_ADMIN_ACTOR,
                    discoverMethod.toUpperCase(),
                    operationUrl,
                    discoverMethod === "get" ? undefined : { root: [scanRoot] }
                );
                assert.equal(httpResult.statusCode, 200, httpResult.body);
                const httpData = responseBody(httpResult)?.data;

                const mcpCall = await controlRequest(
                    HOST_ADMIN_ACTOR,
                    "POST",
                    `${CONTROL_API_OPERATIONS_PATH}/mcp`,
                    mcpRequest("tools/call", { name: discoverTool, arguments: { root: [scanRoot] } }, 5)
                );
                assert.equal(mcpCall.statusCode, 200, mcpCall.body);
                const result = responseBody(mcpCall)?.result as {
                    readonly isError?: boolean;
                    readonly content?: readonly { readonly type?: string; readonly text?: string }[];
                };
                assert.notEqual(result.isError, true, mcpCall.body);
                const toolText = result.content?.find((item) => item.type === "text")?.text;
                assert.ok(toolText);
                assert.deepEqual(JSON.parse(toolText), httpData, "host-admin MCP and HTTP use the same path-taking handler");
                assert.deepEqual(httpData, cliData, "the executable CLI and authenticated HTTP use the same path-taking handler");
            },
            { viewers: "", operators: "", hostAdmins: HOST_ADMIN_ACTOR }
        );
    } finally {
        rmSync(scanRoot, { recursive: true, force: true });
    }
});
