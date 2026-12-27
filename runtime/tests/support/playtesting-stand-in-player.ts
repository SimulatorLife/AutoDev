/**
A deterministic stand-in for the dispatched `playtester` agent.

It is launched exactly where Runtime launches the real agent, holds only the
episode capability Runtime hands it, and plays through the episode's MCP
server: the same Control API route, the same tool list, the same results. No
provider or model is contacted. A script decides each call from what the
previous results said, so a test reads like a player's turn.
*/
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { didHandleControlApiRequest } from "../../src/control-api/request-handler.ts";
import { startEpisodeMcpServer } from "../../src/playtesting/episode-tools/episode-mcp-server.ts";
import type { PlaytestEpisodeToolRegistry } from "../../src/playtesting/episode-tools/episode-tool-registry.ts";
import {
    playtestPlayerIdentity,
    type PlaytestPlayerLauncher,
    type PlaytestPlayerProcessInput,
    type PlaytestPlayerProcessResult
} from "../../src/playtesting/player-process.ts";

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/**
What one MCP tool call returned, as the agent reads it.
*/
export interface StandInToolResult {
    readonly isError: boolean;
    readonly text: string;
    /**
  The text's JSON body, when it ends in one.
  */
    readonly json: Record<string, unknown> | null;
    readonly hasImage: boolean;
}

export interface StandInTurn {
    readonly input: PlaytestPlayerProcessInput;
    readonly tools: () => Promise<readonly string[]>;
    readonly call: (tool: string, arguments_?: Record<string, unknown>) => Promise<StandInToolResult>;
    /**
  Aborted when Runtime terminates the player.
  */
    readonly signal: AbortSignal;
}

/**
One episode's play. It resolves to the exit code the player process would
end with.
*/
export type StandInScript = (turn: StandInTurn) => Promise<number | void>;

function jsonTail(text: string): Record<string, unknown> | null {
    const start = text.indexOf("{");
    if (start === -1) return null;
    try {
        const parsed: unknown = JSON.parse(text.slice(start));
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

async function serveEpisodeRoute(registry: PlaytestEpisodeToolRegistry) {
    const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        const isHandled = await didHandleControlApiRequest(request, response, pathname, { playtestEpisodeTools: registry });
        if (!isHandled) response.writeHead(404).end();
    };
    const server = createServer((request, response) => {
        void handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return { baseUrl: `http://127.0.0.1:${String(address.port)}`, close: () => server.close() };
}

export interface StandInPlayer extends PlaytestPlayerLauncher {
    readonly launches: PlaytestPlayerProcessInput[];
    /**
  Every tool name each episode's MCP server listed when it connected.
  */
    readonly listed: (readonly string[])[];
    /**
  Why a script's turn ended early, so a test can say what went wrong.
  */
    readonly failures: string[];
}

/**
A player launcher whose agent is `script`. With `failLaunch`, launching the
player throws, as a missing provider executable does.
*/
export function standInPlayer(
    registry: PlaytestEpisodeToolRegistry,
    script: StandInScript,
    options: { readonly failLaunch?: Error } = {}
): StandInPlayer {
    const launches: PlaytestPlayerProcessInput[] = [];
    const listed: (readonly string[])[] = [];
    const failures: string[] = [];
    return {
        identity: playtestPlayerIdentity(REPOSITORY_ROOT),
        launches,
        listed,
        failures,
        launch(input) {
            launches.push(input);
            if (options.failLaunch) throw options.failLaunch;
            const terminated = new AbortController();
            const play = async (): Promise<PlaytestPlayerProcessResult> => {
                const route = await serveEpisodeRoute(registry);
                const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
                const client = new Client({ name: "playtester-stand-in", version: "1.0.0" });
                try {
                    const server = await startEpisodeMcpServer({ baseUrl: route.baseUrl, capability: input.capability }, serverTransport);
                    try {
                        await client.connect(clientTransport);
                        const tools = async () => (await client.listTools()).tools.map((tool) => tool.name);
                        listed.push(await tools());
                        const call = async (tool: string, arguments_: Record<string, unknown> = {}): Promise<StandInToolResult> => {
                            const result = await client.callTool({ name: tool, arguments: arguments_ });
                            const content = result.content as readonly { readonly type: string; readonly text?: string }[];
                            const text = content.find((entry) => entry.type === "text")?.text ?? "";
                            return {
                                isError: result.isError === true,
                                text,
                                json: jsonTail(text),
                                hasImage: content.some((entry) => entry.type === "image")
                            };
                        };
                        const exitCode = await script({ input, tools, call, signal: terminated.signal });
                        return { exitCode: exitCode ?? 0, signal: null, timedOut: false, launchFailed: false, diagnostic: null };
                    } finally {
                        await client.close();
                        await server.close();
                    }
                } catch (error) {
                    failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
                    // A call the route refuses after Runtime ended the episode is
                    // how a real agent's turn ends too.
                    return {
                        exitCode: 1,
                        signal: terminated.signal.aborted ? "SIGTERM" : null,
                        timedOut: false,
                        launchFailed: false,
                        diagnostic: error instanceof Error ? error.message : String(error)
                    };
                } finally {
                    route.close();
                }
            };
            return { completion: play(), terminate: () => terminated.abort() };
        }
    };
}

/**
Make a call whose transport may fail once Runtime ends the episode; a failed
call reads as `null`.
*/
export async function callOrNull(turn: StandInTurn, tool: string, arguments_?: Record<string, unknown>): Promise<StandInToolResult | null> {
    try {
        return await turn.call(tool, arguments_);
    } catch {
        return null;
    }
}

/**
The refs of the enabled controls a snapshot reported.
*/
export function controlReferences(snapshot: StandInToolResult): readonly { readonly ref: string; readonly name: string; readonly role: string }[] {
    const controls = snapshot.json?.controls;
    if (!Array.isArray(controls)) return [];
    return (controls as { ref: string; name: string; role: string; enabled: boolean }[])
        .filter((control) => control.enabled)
        .map(({ ref, name, role }) => ({ ref, name, role }));
}

/**
The debrief a stand-in writes, citing `frame`. Without a requested focus
the outcome is unattempted and the focus fields are empty.
*/
export function finishArguments(frame: string, options: { readonly summary?: string; readonly isFocused?: boolean } = {}) {
    const isFocused = options.isFocused ?? true;
    const summary = options.summary ?? "I started the game and played its first screen.";
    return {
        outcome: isFocused ? "achieved" : "unattempted",
        summary,
        objective: isFocused ? "Play the first screen." : null,
        inScope: isFocused ? ["The first screen"] : [],
        forbiddenScope: [],
        stopCriteria: isFocused ? ["The first screen responded."] : [],
        evidence: [frame]
    };
}
