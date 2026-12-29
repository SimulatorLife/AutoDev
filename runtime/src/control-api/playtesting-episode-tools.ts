/**
The Control API route a playtester's MCP server forwards its episode's tool
calls to.

It is authenticated by the episode capability alone, and it can do exactly
two things: list that episode's tools and carry out one call through the
episode's session, which records it. It never accepts an operator or service
credential, and a capability opens no other route.
*/
import type { IncomingMessage, ServerResponse } from "node:http";

import { asRecord } from "@simulatorlife/autodev-core";

import { PLAYTEST_EPISODE_CAPABILITY_HEADER, type PlaytestEpisodeToolRegistry } from "../playtesting/episode-tools/episode-tool-registry.ts";
import { errorBody, sendJson } from "../router/proxy.ts";
import { controlApiHeader } from "../shared/control-api-authorization.ts";
import { readControlApiJsonObject } from "./json-request-body.ts";

const MAX_TOOL_REQUEST_BYTES = 65_536;
const NO_STORE = { "cache-control": "no-store" } as const;

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
    sendJson(response, status, errorBody(message, "autodev_control_api_error", { code }), NO_STORE);
}

export async function handlePlaytestEpisodeToolRequest(
    request: IncomingMessage,
    response: ServerResponse,
    registry: PlaytestEpisodeToolRegistry
): Promise<void> {
    const session = registry.resolve(controlApiHeader(request, PLAYTEST_EPISODE_CAPABILITY_HEADER));
    if (session === null) {
        sendError(response, 401, "autodev_control_playtesting_episode_unknown", "The episode capability is not open.");
        return;
    }
    if (request.method !== "POST") {
        sendError(response, 405, "autodev_control_api_method", "Episode tools accept POST only.");
        return;
    }
    const body = await readControlApiJsonObject(request, response, MAX_TOOL_REQUEST_BYTES);
    if (!body.ok) {
        sendError(response, body.status, body.code, body.message);
        return;
    }
    const { method, tool } = body.body;
    if (method === "list") {
        sendJson(response, 200, { tools: session.tools() }, NO_STORE);
        return;
    }
    if (method !== "call" || typeof tool !== "string" || (body.body.arguments !== undefined && asRecord(body.body.arguments) === null)) {
        sendError(
            response,
            400,
            "autodev_control_api_invalid_request",
            'An episode tool request is {"method":"list"} or {"method":"call","tool":...,"arguments":{...}}.'
        );
        return;
    }
    const result = await session.call(tool, body.body.arguments ?? {});
    sendJson(response, 200, result, NO_STORE);
}
