import { existsSync, lstatSync, readFileSync } from "node:fs";

import { isRecord } from "@simulatorlife/autodev-core";
import { atomicWriteSync, parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { codexEnvironmentHeaders } from "@simulatorlife/autodev-runtime/shared/mcp-headers";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import { compareStrings } from "../shared/sorting.ts";
import { parseArguments, requiredArgument } from "./cli-arguments.ts";
import { ConfigError, parseTomlFile, type TomlTable } from "./config-files.ts";

const LAUNCH_KEYS = ["command", "args", "cwd", "url", "bearer_token_env_var", "http_headers"] as const;

function renderServerEntry(name: string, serverTable: Record<string, unknown>): Record<string, unknown> {
    const launch: Record<string, unknown> = {};
    for (const key of LAUNCH_KEYS) {
        if (serverTable[key] !== undefined) launch[key] = serverTable[key];
    }
    // Canonical `.rulesync/mcp.jsonc` spells HTTP headers as `headers`; keep
    // `${VAR}` references verbatim under `http_headers` without embedding secrets.
    if (isRecord(serverTable.headers)) {
        const existingHeaders = isRecord(launch.http_headers) ? (launch.http_headers as Record<string, string>) : {};
        const canonicalHeaders: Record<string, string> = {};
        for (const [headerName, headerValue] of Object.entries(serverTable.headers)) {
            if (typeof headerValue !== "string" || !headerValue.trim()) {
                throw new ConfigError(`MCP source declares invalid header '${headerName}' for ${name}`);
            }
            canonicalHeaders[headerName] = headerValue;
        }
        launch.http_headers = { ...existingHeaders, ...canonicalHeaders };
    }
    if (serverTable.env_http_headers !== undefined) {
        const environmentHeaders = codexEnvironmentHeaders(serverTable.env_http_headers);
        if (environmentHeaders === null) {
            throw new ConfigError(`MCP source declares invalid env_http_headers for ${name}`);
        }
        const headers = launch.http_headers;
        launch.http_headers = {
            ...(isRecord(headers) && (headers as Record<string, string>)),
            ...environmentHeaders
        };
    }
    return launch;
}

/**
Render the canonical MCP server catalogue directly from `.rulesync/mcp.jsonc`
(without routing through a temporary Codex `config.toml` projection).

A registration names the gateway-facing adapter a client launches; the
`gatewayBackends` section names the backend the gateway itself owns. A server
that declares a backend is catalogued by that backend, so the catalogue holds
the remote URL and its credential references instead of the client's adapter.
The catalogue is the gateway's own view of its backends: a client's enablement
flags never change what the gateway serves.
*/
/**
The servers an MCP source registers and the gateway backends it declares.
*/
interface BridgeMcpSource {
    readonly servers: Record<string, unknown>;
    readonly backends: Record<string, unknown>;
}

/**
Apply the applied target's own server overrides to the declared servers.
*/
function mergeCodexOverrides(servers: Record<string, unknown>, overrides: Record<string, unknown>): void {
    for (const [name, override] of Object.entries(overrides)) {
        if (override === null) {
            delete servers[name];
            continue;
        }
        if (!isRecord(override)) continue;
        const base = isRecord(servers[name]) ? { ...(servers[name] as Record<string, unknown>) } : {};
        if (override.url !== undefined && override.command === undefined) {
            delete base.command;
            delete base.args;
            delete base.cwd;
        } else if (override.command !== undefined && override.url === undefined) {
            delete base.url;
            delete base.bearer_token_env_var;
            delete base.headers;
            delete base.http_headers;
            delete base.env_http_headers;
        }
        servers[name] = { ...base, ...override };
    }
}

/**
A registration names the gateway-facing adapter a client launches. A
registration that names a backend instead would reach that backend directly,
outside the gateway's policy, credentials and lifecycle.
*/
function assertRegisteredAdapters(servers: Record<string, unknown>, backends: Record<string, unknown>): void {
    for (const [name, server] of Object.entries(servers)) {
        if (!isRecord(server) || isRecord(backends[name])) continue;
        if (server.url !== undefined) {
            throw new ConfigError(
                `MCP source declares a backend URL for ${name}; declare the backend in gatewayBackends and register the gateway-facing adapter.`
            );
        }
    }
}

function readJsoncMcpSource(source: string): BridgeMcpSource {
    let parsed: Record<string, unknown>;
    try {
        parsed = parseJsoncObject(readFileSync(source, "utf8"), source);
    } catch (error) {
        throw new ConfigError(`unable to read MCP source ${source}: ${errorMessage(error)}`);
    }
    if (!isRecord(parsed.mcpServers) || Object.keys(parsed.mcpServers).length === 0) {
        throw new ConfigError(`MCP source declares no mcpServers: ${source}`);
    }
    if (parsed.gatewayBackends !== undefined && !isRecord(parsed.gatewayBackends)) {
        throw new ConfigError(`MCP source declares an invalid gatewayBackends section: ${source}`);
    }
    const backends = isRecord(parsed.gatewayBackends) ? parsed.gatewayBackends : {};
    // The catalogue names every server the applied target declares, so the
    // applied configuration and the declaration it comes from describe the
    // same set. A target's own governance keys never reach here.
    const servers: Record<string, unknown> = { ...parsed.mcpServers };
    if (isRecord(parsed.codexcli) && isRecord(parsed.codexcli.mcpServers)) {
        mergeCodexOverrides(servers, parsed.codexcli.mcpServers);
    }
    assertRegisteredAdapters(servers, backends);
    return { servers, backends };
}

function readTomlMcpSource(source: string): BridgeMcpSource {
    const parsedServers = parseTomlFile(source, "MCP source").mcp_servers;
    if (!parsedServers || typeof parsedServers !== "object" || Array.isArray(parsedServers) || Object.keys(parsedServers).length === 0) {
        throw new ConfigError(`MCP source declares no mcp_servers: ${source}`);
    }
    return { servers: parsedServers as TomlTable, backends: {} };
}

function buildCatalogue(servers: Record<string, unknown>, backends: Record<string, unknown>): Record<string, Record<string, unknown>> {
    const catalogue: Record<string, Record<string, unknown>> = {};
    for (const name of Object.keys(servers).sort(compareStrings)) {
        const server = servers[name];
        if (!isRecord(server)) continue;
        const backend = isRecord(backends[name]) ? (backends[name] as Record<string, unknown>) : server;
        catalogue[name] = renderServerEntry(name, backend);
    }
    return catalogue;
}

function assertGatewayBackendsRegistered(servers: Record<string, unknown>, backends: Record<string, unknown>): void {
    for (const name of Object.keys(backends).sort(compareStrings)) {
        if (servers[name] === undefined) {
            throw new ConfigError(`MCP source declares a gateway backend for an unregistered server: ${name}`);
        }
        const backend = backends[name];
        if (!isRecord(backend)) {
            throw new ConfigError(`MCP source declares an invalid gateway backend: ${name}`);
        }
        if (typeof backend.url !== "string" || !backend.url.trim()) {
            throw new ConfigError(`MCP source declares a gateway backend without a URL: ${name}`);
        }
        if (backend.command !== undefined) {
            throw new ConfigError(`MCP source declares a command for a gateway backend: ${name}`);
        }
    }
}

export function renderBridgeMcpCatalogue(source: string): string {
    const { servers, backends } =
        source.endsWith(".jsonc") || source.endsWith(".json") ? readJsoncMcpSource(source) : readTomlMcpSource(source);
    const catalogue = buildCatalogue(servers, backends);
    assertGatewayBackendsRegistered(servers, backends);
    return `${JSON.stringify(catalogue, null, 2)}\n`;
}

export function runBridgeMcpCatalogue(source: string, output: string, shouldCheck = false): number {
    const rendered = renderBridgeMcpCatalogue(source);
    if (shouldCheck) {
        if (existsSync(output) && !lstatSync(output).isSymbolicLink() && readFileSync(output, "utf8") === rendered) {
            writeLine(`ok bridge MCP catalogue ${output}`);
            return 0;
        }
        writeLine(`missing-or-drifted bridge MCP catalogue ${output}`);
        return 1;
    }
    atomicWriteSync(output, rendered, { mode: 0o644, skipUnchanged: true });
    writeLine(`rendered bridge MCP catalogue into ${output}`);
    return 0;
}

function runEntryPoint(): void {
    try {
        const { values, flags } = parseArguments(process.argv.slice(2));
        process.exitCode = runBridgeMcpCatalogue(requiredArgument(values, "mcp-source"), requiredArgument(values, "output"), flags.has("check"));
    } catch (error) {
        writeErrorLine(`render-bridge-mcp-catalogue: ${errorMessage(error)}`);
        process.exitCode = 2;
    }
}

if (isEntryPoint(import.meta.url)) {
    runEntryPoint();
}
