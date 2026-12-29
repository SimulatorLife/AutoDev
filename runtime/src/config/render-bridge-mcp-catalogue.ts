import { existsSync, lstatSync, readFileSync } from "node:fs";

import { isRecord } from "@simulatorlife/autodev-core";
import { loadRuleSyncMcpTargetInventoryFromFile } from "@simulatorlife/autodev-data";
import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { codexEnvironmentHeaders } from "@simulatorlife/autodev-runtime/shared/mcp-headers";

import { compareStrings } from "../shared/sorting.ts";
import { ConfigError, parseTomlFile, type TomlTable } from "./config-files.ts";

const BRIDGE_MCP_TARGET = "codexcli";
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
    const inventory = loadRuleSyncMcpTargetInventoryFromFile(source, BRIDGE_MCP_TARGET);
    if (inventory.valid === null) {
        throw new ConfigError(`unable to read MCP source ${source}`);
    }
    if (inventory.valid === false) {
        const details = inventory.issues.map((issue) => `${issue.location}: ${issue.message}`).join("; ");
        throw new ConfigError(`invalid MCP source ${source}: ${details || "unknown error"}`);
    }
    if (inventory.servers.length === 0) {
        throw new ConfigError(`MCP source declares no mcpServers: ${source}`);
    }
    if (inventory.unregisteredGatewayBackends.length > 0) {
        throw new ConfigError(`MCP source declares a gateway backend for an unregistered server: ${inventory.unregisteredGatewayBackends[0]}`);
    }
    const servers: Record<string, unknown> = {};
    const backends: Record<string, unknown> = {};
    // Retain client `disabled: true` registrations in the gateway catalogue so
    // other role surfaces can still reach their backends; only explicit `null`
    // exclusions are omitted by the resolved target inventory.
    for (const entry of inventory.servers) {
        servers[entry.name] = entry.registration;
        if (entry.gatewayBackend !== null) backends[entry.name] = entry.gatewayBackend;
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
    const { servers, backends } = source.endsWith(".jsonc") || source.endsWith(".json") ? readJsoncMcpSource(source) : readTomlMcpSource(source);
    const catalogue = buildCatalogue(servers, backends);
    assertGatewayBackendsRegistered(servers, backends);
    return `${JSON.stringify(catalogue, null, 2)}\n`;
}

export function writeBridgeMcpCatalogueToFile(source: string, output: string): void {
    atomicWriteSync(output, renderBridgeMcpCatalogue(source), { mode: 0o644, skipUnchanged: true });
}

export function isBridgeMcpCatalogueCurrent(source: string, output: string): boolean {
    return existsSync(output) && !lstatSync(output).isSymbolicLink() && readFileSync(output, "utf8") === renderBridgeMcpCatalogue(source);
}
