/**
The playtester's `playtest` MCP server: one episode's tools, forwarded to the
Runtime that owns the episode.

The server holds no state of its own and decides nothing: it lists the tools
the episode offers and forwards each call, with the episode capability
Runtime gave it, to the Control API route that carries the call out and
records it. A tool the episode stops offering is withdrawn from the list.
*/
import { readFileSync } from "node:fs";

import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isPlaytestEpisodeToolName, type PlaytestEpisodeToolName } from "@simulatorlife/autodev-core";
import type { z } from "zod";

import { PLAYTEST_EPISODE_CAPABILITY_HEADER, PLAYTEST_EPISODE_TOOLS_PATH } from "./episode-tool-registry.ts";
import type { PlaytestEpisodeToolResult } from "./episode-tool-session.ts";
import { EPISODE_TOOL_INPUTS } from "./tool-inputs.ts";

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
/**
An input that waits holds the call for its wait and a moment more; a launch
holds it for the install, build and readiness bounds of the game session.
*/
const CALL_TIMEOUT_MS = 30 * 60 * 1000;

export interface EpisodeToolEndpoint {
    readonly baseUrl: string;
    readonly capability: string;
    readonly fetcher?: typeof fetch;
}

/**
Where the episode's tools are and the capability that opens them, from the
environment Runtime started this server with.
*/
export function episodeToolEndpointFromEnvironment(environment: NodeJS.ProcessEnv): EpisodeToolEndpoint {
    const capabilityFile = environment.AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE?.trim();
    if (!capabilityFile) throw new Error("The trusted playtest episode capability is not configured.");
    const capability = readFileSync(capabilityFile, "utf8").trim();
    const configured = environment.AUTODEV_CONTROL_API_BASE_URL?.trim();
    const host = environment.AUTODEV_CONTROL_API_LISTEN_HOST?.trim();
    const port = environment.AUTODEV_CONTROL_API_LISTEN_PORT?.trim() || "4101";
    const baseUrl = configured || (host ? `http://${host}:${port}` : "");
    if (!baseUrl) throw new Error("Configure the private Runtime Control API URL before starting the playtest episode server.");
    return { baseUrl, capability };
}

function loopbackOrigin(value: string): string {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || !LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) || url.username || url.password) {
        throw new TypeError("The playtest episode server reaches Runtime only on loopback.");
    }
    return url.origin;
}

async function boundedJson(response: Response): Promise<unknown> {
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new TypeError("The episode tool response exceeded its bound.");
    return JSON.parse(text);
}

/**
A client for one episode's tools.
*/
export function episodeToolClient(endpoint: EpisodeToolEndpoint): {
    list(): Promise<readonly PlaytestEpisodeToolName[]>;
    call(tool: string, input: unknown): Promise<PlaytestEpisodeToolResult>;
} {
    const origin = loopbackOrigin(endpoint.baseUrl);
    const fetcher = endpoint.fetcher ?? fetch;
    const post = async (body: unknown): Promise<unknown> => {
        const response = await fetcher(new URL(PLAYTEST_EPISODE_TOOLS_PATH, origin), {
            method: "POST",
            headers: { "content-type": "application/json", [PLAYTEST_EPISODE_CAPABILITY_HEADER]: endpoint.capability },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
        });
        const value = await boundedJson(response);
        if (!response.ok) throw new Error(`The episode refused the request (HTTP ${String(response.status)}).`);
        return value;
    };
    return {
        async list() {
            const value = (await post({ method: "list" })) as { readonly tools?: unknown };
            if (!Array.isArray(value.tools)) throw new TypeError("The episode listed no tools.");
            return value.tools.filter(isPlaytestEpisodeToolName);
        },
        async call(tool, input) {
            return (await post({ method: "call", tool, arguments: input })) as PlaytestEpisodeToolResult;
        }
    };
}

function toolResult(result: PlaytestEpisodeToolResult): CallToolResult {
    return {
        content: [
            { type: "text", text: result.text },
            ...(result.image === null ? [] : [{ type: "image" as const, data: result.image.data, mimeType: result.image.mediaType }])
        ],
        ...(result.outcome !== "completed" && { isError: true })
    };
}

/**
Serve one episode's tools on `transport`.
*/
export async function startEpisodeMcpServer(endpoint: EpisodeToolEndpoint, transport: Transport): Promise<McpServer> {
    const client = episodeToolClient(endpoint);
    const offered = await client.list();
    const server = new McpServer({ name: "playtest", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
    const registered = new Map<PlaytestEpisodeToolName, RegisteredTool>();
    const withdraw = (tools: readonly PlaytestEpisodeToolName[]): void => {
        for (const [name, tool] of registered) {
            if (!tools.includes(name) && tool.enabled) tool.disable();
        }
    };
    for (const name of offered) {
        const definition = EPISODE_TOOL_INPUTS[name];
        registered.set(
            name,
            server.registerTool(
                name,
                { description: definition.description, inputSchema: definition.input as z.ZodObject },
                async (input: Record<string, unknown>) => {
                    const result = await client.call(name, input);
                    withdraw(result.tools);
                    return toolResult(result);
                }
            )
        );
    }
    await server.connect(transport);
    return server;
}
