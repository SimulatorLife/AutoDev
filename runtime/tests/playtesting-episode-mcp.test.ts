import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { compareStrings } from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { startEpisodeMcpServer } from "../src/playtesting/episode-tools/episode-mcp-server.ts";
import {
    PLAYTEST_EPISODE_CAPABILITY_HEADER,
    PLAYTEST_EPISODE_TOOLS_PATH,
    PlaytestEpisodeToolRegistry
} from "../src/playtesting/episode-tools/episode-tool-registry.ts";
import { harness, LAUNCH } from "./support/playtesting-episode-tools.ts";

async function serve(request: IncomingMessage, response: ServerResponse, pathname: string, registry: PlaytestEpisodeToolRegistry): Promise<void> {
    const isHandled = await didHandleControlApiRequest(request, response, pathname, { playtestEpisodeTools: registry });
    if (!isHandled) response.writeHead(404).end();
}

async function controlApi(registry: PlaytestEpisodeToolRegistry): Promise<{ readonly origin: string; readonly server: Server }> {
    const server = createServer((request, response) => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        void serve(request, response, pathname, registry);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return { origin: `http://127.0.0.1:${String(address.port)}`, server };
}

async function post(
    origin: string,
    pathname: string,
    headers: Record<string, string>,
    body: unknown
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
    const response = await fetch(origin + pathname, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body)
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test("the playtester's MCP server offers exactly the episode's tools and every call it forwards is recorded", async () => {
    const registry = new PlaytestEpisodeToolRegistry();
    const fixture = harness();
    const grant = registry.register(fixture.session);
    const api = await controlApi(registry);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = await startEpisodeMcpServer({ baseUrl: api.origin, capability: grant.capability }, serverTransport);
    const client = new Client({ name: "playtester", version: "1.0.0" });
    let listChanged = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        listChanged += 1;
    });
    try {
        await client.connect(clientTransport);
        const listed = (await client.listTools()).tools.map((tool) => tool.name).toSorted(compareStrings);
        assert.deepEqual(listed, fixture.session.tools().toSorted(compareStrings));
        assert.ok(listed.every((name) => name.startsWith("playtest.")));
        assert.ok(listed.every((name) => !/browser_|evaluate|shell|write/iu.test(name)));

        const launched = await client.callTool({ name: "playtest.launchGame", arguments: LAUNCH });
        assert.equal(launched.isError, undefined);
        const shot = await client.callTool({ name: "playtest.screenshot", arguments: {} });
        const content = shot.content as { readonly type: string; readonly mimeType?: string }[];
        assert.deepEqual(
            content.map((entry) => [entry.type, entry.mimeType ?? null]),
            [
                ["text", null],
                ["image", "image/png"]
            ]
        );
        // A first-time player's snapshot tools are withdrawn once the game is ready.
        assert.ok(listChanged > 0);
        const afterLaunch = (await client.listTools()).tools.map((tool) => tool.name);
        assert.ok(!afterLaunch.includes("playtest.readFile"));
        assert.deepEqual(
            fixture.session.timeline().map((event) => event.tool),
            ["playtest.launchGame", "playtest.screenshot"]
        );
    } finally {
        await client.close();
        await server.close();
        grant.revoke();
        api.server.close();
        fixture.cleanup();
    }
});

test("the episode route takes only an open capability, and a capability opens nothing else", async () => {
    const registry = new PlaytestEpisodeToolRegistry();
    const fixture = harness();
    const grant = registry.register(fixture.session);
    const api = await controlApi(registry);
    try {
        const unknown = await post(
            api.origin,
            PLAYTEST_EPISODE_TOOLS_PATH,
            { [PLAYTEST_EPISODE_CAPABILITY_HEADER]: "x".repeat(43) },
            { method: "list" }
        );
        assert.equal(unknown.status, 401);
        const bearer = await post(api.origin, PLAYTEST_EPISODE_TOOLS_PATH, { authorization: "Bearer " + grant.capability }, { method: "list" });
        assert.equal(bearer.status, 401);
        const elsewhere = await post(
            api.origin,
            "/control/operations/playtesting/run",
            { [PLAYTEST_EPISODE_CAPABILITY_HEADER]: grant.capability },
            { workspaceId: "fixture/episode-tools" }
        );
        assert.ok([401, 403, 503].includes(elsewhere.status), String(elsewhere.status));

        // A call made straight to the route, past the MCP server, is still recorded.
        const direct = await post(
            api.origin,
            PLAYTEST_EPISODE_TOOLS_PATH,
            { [PLAYTEST_EPISODE_CAPABILITY_HEADER]: grant.capability },
            { method: "call", tool: "playtest.evaluate", arguments: { script: "1" } }
        );
        assert.equal(direct.status, 200);
        assert.equal(direct.body.refusal, "unknown-tool");
        assert.deepEqual(
            fixture.session.timeline().map((event) => [event.requestedTool, event.refusal]),
            [["playtest.evaluate", "unknown-tool"]]
        );

        grant.revoke();
        const revoked = await post(
            api.origin,
            PLAYTEST_EPISODE_TOOLS_PATH,
            { [PLAYTEST_EPISODE_CAPABILITY_HEADER]: grant.capability },
            { method: "list" }
        );
        assert.equal(revoked.status, 401);
        assert.equal(registry.size, 0);
    } finally {
        api.server.close();
        fixture.cleanup();
    }
});
