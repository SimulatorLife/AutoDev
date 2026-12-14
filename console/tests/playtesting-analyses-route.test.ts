import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { NextRequest } from "next/server.js";

import { GET, POST } from "../app/api/playtesting/analyses/route.ts";

import {
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID
} from "@simulatorlife/autodev-core";

const WORKSPACE_ID = "owner/game";
const API_PATH = "http://console.test/api/playtesting/analyses";
const OPERATION_PATH = "/control/operations/playtesting/";
const CONTROL_API_BASE_URL = "http://127.0.0.1:4101";

function dispatchResponse(episodeIds: readonly string[], requireFindings = false) {
    const packets = episodeIds.length > 0 ? [{ episodeId: episodeIds[0]!, batchId: "batch-1", packetId: "packet-a" }] : [];
    const receipts = episodeIds.slice(packets.length).map((episodeId) => ({
        episodeId,
        batchId: "batch-1",
        reason: "unknown-session",
        detail: "The session does not exist in the authorized workspace."
    }));
    return {
        schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
        operation: "dispatch",
        workspaceId: WORKSPACE_ID,
        requested: episodeIds.length,
        packets,
        receipts,
        budget: [],
        analysis:
            packets.length === 0
                ? null
                : {
                      analysisId: "analysis-1",
                      workspaceId: WORKSPACE_ID,
                      status: "running",
                      createdAt: "2026-10-14T12:00:00.000Z",
                      finishedAt: null,
                      requestedEpisodeIds: [...episodeIds],
                      packets,
                      receipts,
                      budget: [],
                      reviews: [],
                      synthesisId: null,
                      error: null,
                      ...(requireFindings && { analysisKind: "confirmatory", requireFindings: true })
                  }
    };
}

function incurSuccess(data: unknown): Response {
    return Response.json({ ok: true, data });
}


function request(workspaceId: string, episodeIds: unknown, init: { origin?: string; requireFindings?: string } = {}): NextRequest {
    const body = new URLSearchParams({
        workspaceId,
        episodeIds: JSON.stringify(episodeIds)
    });
    if (init.requireFindings !== undefined) {
        body.set("requireFindings", init.requireFindings);
    }
    return new NextRequest(API_PATH, {
        method: "POST",
        headers: {
            accept: "application/json",
            origin: init.origin ?? "http://console.test",
            host: "console.test",
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded"
        },
        body
    });
}

async function withToken<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "a".repeat(64);
    try {
        return await run();
    } finally {
        if (previous === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previous;
    }
}

function requestUrl(input: RequestInfo | URL): string {
    return input instanceof Request ? input.url : String(input);
}

async function requestBody(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
    if (typeof init?.body === "string") return init.body;
    return input instanceof Request ? input.clone().text() : "";
}

test("the route dispatches the selected packets and returns every receipt", async () => {
    await withToken(async () => {
        const selected = ["episode-a", "episode-b", "episode-c"] as const;
        let forwarded: unknown = null;
        let forwardedUrl = "";
        const fetchMock = mock.method(globalThis, "fetch", (async (input, init) => {
            forwardedUrl = requestUrl(input);
            forwarded = JSON.parse(await requestBody(input, init));
            return incurSuccess(dispatchResponse(selected));
        }) as typeof fetch);
        try {
            const response = await POST(request(WORKSPACE_ID, selected));
            assert.equal(response.status, 202);
            assert.equal(new URL(forwardedUrl).pathname, OPERATION_PATH + "dispatchCrossSessionReview");
            assert.deepEqual(forwarded, { workspaceId: WORKSPACE_ID, episodeIds: [...selected] });
            const body = (await response.json()) as {
                kind: string;
                data: { packets: readonly unknown[]; receipts: readonly unknown[] };
            };
            assert.equal(body.kind, "ok");
            assert.equal(body.data.packets.length, 1);
            assert.equal(body.data.receipts.length, 2);
            assert.equal(response.headers.get("cache-control"), "no-store");
        } finally {
            fetchMock.mock.restore();
        }
    });
});

test("a findings request reaches the Runtime as a findings request", async () => {
    await withToken(async () => {
        let forwarded: unknown = null;
        const fetchMock = mock.method(globalThis, "fetch", (async (input, init) => {
            forwarded = JSON.parse(await requestBody(input, init));
            return incurSuccess(dispatchResponse(["episode-a"], true));
        }) as typeof fetch);
        try {
            const response = await POST(request(WORKSPACE_ID, ["episode-a"], { requireFindings: "true" }));
            assert.equal(response.status, 202);
            assert.deepEqual(forwarded, { workspaceId: WORKSPACE_ID, episodeIds: ["episode-a"], requireFindings: true });
        } finally {
            fetchMock.mock.restore();
        }
    });
});

test("a malformed findings flag is refused rather than read as a hypothesis review", async () => {
    await withToken(async () => {
        let calls = 0;
        const fetchMock = mock.method(globalThis, "fetch", (async () => {
            calls += 1;
            return incurSuccess({});
        }) as typeof fetch);
        try {
            for (const flag of ["yes", "1", "TRUE", ""]) {
                const response = await POST(request(WORKSPACE_ID, ["episode-a"], { requireFindings: flag }));
                assert.equal(response.status, 400, flag);
            }
            assert.equal(calls, 0);
        } finally {
            fetchMock.mock.restore();
        }
    });
});

test("a response that drops a selected session is refused", async () => {
    await withToken(async () => {
        const incomplete = {
            ...dispatchResponse(["episode-a", "episode-b", "episode-c"]),
            packets: [{ episodeId: "episode-a", batchId: "batch-1", packetId: "packet-a" }],
            receipts: [{ episodeId: "episode-b", batchId: "batch-1", reason: "unknown-session", detail: "Missing third session." }]
        };
        const fetchMock = mock.method(globalThis, "fetch", (async () => incurSuccess(incomplete)) as typeof fetch);
        try {
            const response = await POST(request(WORKSPACE_ID, ["episode-a", "episode-b", "episode-c"]));
            assert.equal(response.status, 502);
            const body = (await response.json()) as { code: string };
            assert.equal(body.code, "autodev_control_playtesting_invalid_response");
        } finally {
            fetchMock.mock.restore();
        }
    });
});

test("status reads are workspace-scoped and keep the Runtime run identity", async () => {
    await withToken(async () => {
        let requestedUrl = "";
        const fetchMock = mock.method(globalThis, "fetch", (async (input) => {
            requestedUrl = requestUrl(input);
            return incurSuccess({
                schema: CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
                workspaceId: WORKSPACE_ID,
                syntheses: [],
                runs: [
                    {
                        analysisId: "analysis-1",
                        workspaceId: WORKSPACE_ID,
                        status: "running",
                        createdAt: "2026-10-14T12:00:00.000Z",
                        finishedAt: null,
                        requestedEpisodeIds: ["episode-a"],
                        packets: [{ episodeId: "episode-a", batchId: "batch-1", packetId: "packet-a" }],
                        receipts: [],
                        budget: [],
                        reviews: [],
                        synthesisId: null,
                        error: null
                    }
                ]
            });
        }) as typeof fetch);
        try {
            const statusRequest = new NextRequest(`${API_PATH}?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`);
            const response = await GET(statusRequest);
            assert.equal(response.status, 200);
            assert.equal(new URL(requestedUrl).pathname, OPERATION_PATH + "listAnalystReviewRuns");
            assert.equal(new URL(requestedUrl).searchParams.get("workspaceId"), WORKSPACE_ID);
            const body = (await response.json()) as { data: { runs: readonly unknown[] } };
            assert.equal(body.data.runs.length, 1);
            assert.equal(response.headers.get("cache-control"), "no-store");
        } finally {
            fetchMock.mock.restore();
        }
    });
});

test("malformed and cross-origin selections are refused before any request", async () => {
    await withToken(async () => {
        let calls = 0;
        const fetchMock = mock.method(globalThis, "fetch", (async () => {
            calls += 1;
            return Response.json({ ok: false, error: { code: "autodev_control_api_validation_error", message: "The operation input is invalid." } }, { status: 400 });
        }) as typeof fetch);
        try {
            for (const selection of ["not-an-array", [123]]) {
                const response = await POST(request(WORKSPACE_ID, selection));
                assert.equal(response.status, 400, JSON.stringify(selection));
            }
            for (const [workspaceId, selection] of [
                [WORKSPACE_ID, []],
                [WORKSPACE_ID, ["episode-a", "not valid"]],
                [WORKSPACE_ID, ["episode-a", "episode-a"]],
                ["not-canonical", ["episode-a"]]
            ] as const) {
                const response = await POST(request(workspaceId, selection));
                assert.equal(response.status, 400, JSON.stringify({ workspaceId, selection }));
            }
            const crossOrigin = await POST(request(WORKSPACE_ID, ["episode-a"], { origin: "http://evil.test" }));
            assert.equal(crossOrigin.status, 403);
            assert.equal(calls, 4, "schema-invalid operation inputs reach the canonical API definition");
        } finally {
            fetchMock.mock.restore();
        }
    });
});
