import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { CONTROL_API_SEARCH_SCHEMA_ID, type ControlApiSearchResponse } from "@simulatorlife/autodev-core";

import { GET } from "../app/api/console/search/route.ts";

async function withSearchRoute(
    token: string | null,
    query: string,
    respond: (url: string) => Response
): Promise<{
    readonly response: Response;
    readonly requests: readonly string[];
}> {
    const previous = {
        AUTODEV_CONTROL_API_TOKEN: process.env.AUTODEV_CONTROL_API_TOKEN,
        AUTODEV_CONTROL_API_BASE_URL: process.env.AUTODEV_CONTROL_API_BASE_URL,
        HOME: process.env.HOME,
        CODEX_HOME: process.env.CODEX_HOME
    };
    const requests: string[] = [];
    if (token === null) {
        delete process.env.AUTODEV_CONTROL_API_TOKEN;
        process.env.HOME = "";
        delete process.env.CODEX_HOME;
    } else process.env.AUTODEV_CONTROL_API_TOKEN = token;
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://control.test";
    const fetchMock = mock.method(globalThis, "fetch", (async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        requests.push(url);
        return respond(url);
    }) as typeof fetch);
    try {
        const request = new Request(`http://console.test/api/console/search?${new URLSearchParams({ q: query }).toString()}`);
        return { response: await GET(request), requests };
    } finally {
        fetchMock.mock.restore();
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
}

function searchResponse(query: string, overrides: Partial<ControlApiSearchResponse> = {}): ControlApiSearchResponse {
    return { schema: CONTROL_API_SEARCH_SCHEMA_ID, query, results: [], unavailableSources: [], ...overrides };
}

test("free-form input is resolved by the canonical search operation, with no entity type chosen", async () => {
    const provider = {
        kind: "provider",
        id: "codex",
        title: "codex",
        detail: "Provider",
        consolePath: "/providers/codex",
        matchType: "exact"
    } as const;
    const { response, requests } = await withSearchRoute("search-test-token", " codex ", () =>
        Response.json({ ok: true, data: searchResponse("codex", { results: [provider], unavailableSources: ["models"] }) })
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { query: "codex", results: [provider], unavailableSources: ["models"] });
    assert.equal(requests.length, 1);
    const searchUrl = new URL(requests[0]!);
    assert.equal(searchUrl.pathname, "/control/operations/search");
    assert.equal(searchUrl.searchParams.get("query"), "codex");
    assert.equal(searchUrl.searchParams.has("kind"), false);
});

test("an incompatible search response or a missing configuration is reported as one unavailable source", async () => {
    const incompatible = await withSearchRoute("search-test-token", "codex", () => Response.json({ ok: true, data: { schema: "unrecognized" } }));
    assert.equal(incompatible.response.status, 503);
    assert.deepEqual((await incompatible.response.json()).unavailableSources, ["endpoint"]);

    const missingConfig = await withSearchRoute(null, "codex", () => {
        throw new Error("configuration must prevent a request");
    });
    assert.equal(missingConfig.response.status, 503);
    assert.deepEqual((await missingConfig.response.json()).unavailableSources, ["configuration"]);
    assert.deepEqual(missingConfig.requests, []);
});
