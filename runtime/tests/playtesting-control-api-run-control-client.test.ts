import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    PLAYTESTS_ANALYST_ROLE,
    playtestVisualEpisodeRecordId
} from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { createPlaytestControlApiRunClient, playtestControlApiRunClientFromEnvironment } from "../src/playtesting/control-api-run-control-client.ts";
import { controlApiBaseUrl } from "../src/playtesting/player-process.ts";
import {
    PlaytestAnalysisSelectionError,
    PlaytestMcpAuthorizationError,
    PlaytestMcpConflictError,
    type PlaytestMcpSession,
    PlaytestMcpUnavailableError,
    PlaytestMcpValidationError,
    type PlaytestRunControl
} from "../src/playtesting/run-control.ts";
import { responseRecorder } from "./support/control-api-harness.ts";
import { readyPlaytestingCapabilities } from "./support/playtesting-grant.ts";
import { visualLaunchRequest } from "./support/playtesting-launch.ts";
import { createPlaytestMcpServer } from "./support/playtesting-mcp.ts";

const WORKSPACE = "fixture/game";
const SESSION: PlaytestMcpSession = {
    workspaceId: WORKSPACE,
    role: "root",
    actor: "agent-1",
    taskId: "task-1",
    runId: "run-1"
};

function jsonResponse(value: unknown, status = 200): Response {
    return Response.json(value, { status });
}

test("Playtest Control API client forwards typed run operations and host-bound session identity", async () => {
    const calls: Array<{
        url: string;
        method: string;
        headers: Headers;
        body: string | null;
    }> = [];
    const responses = [
        readyPlaytestingCapabilities(WORKSPACE),
        {
            batchId: "batch-1",
            assignmentCount: 1,
            assignmentIds: ["a-0001"],
            sessions: [{ assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-1", "a-0001") }],
            createdAt: "2026-10-10T00:00:00Z",
            status: "running"
        },
        {
            requestId: "client-request-1",
            state: "accepted",
            batchId: "batch-1",
            assignmentCount: 1,
            assignmentIds: ["a-0001"],
            sessions: [{ assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-1", "a-0001") }],
            createdAt: "2026-10-10T00:00:00Z",
            status: "running"
        },
        {
            runs: [
                {
                    batchId: "batch-1",
                    assignmentCount: 1,
                    createdAt: "2026-10-10T00:00:00Z",
                    sessions: [{ assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-1", "a-0001") }],
                    status: {
                        batchId: "batch-1",
                        status: "running",
                        cancellationReason: null,
                        result: null,
                        error: null
                    }
                }
            ]
        },
        {
            batchId: "batch-1",
            status: "completed",
            cancellationReason: null,
            result: {
                batchId: "batch-1",
                assignmentCount: 1,
                outcomes: [
                    {
                        assignmentId: "a-0001",
                        episodeId: "episode-1",
                        state: "completed",
                        started: true,
                        eligible: true
                    }
                ]
            },
            error: null
        },
        {
            batchId: "batch-1",
            cancellationRequested: false
        }
    ];
    const fetcher: typeof fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
            url: String(input),
            method: init?.method ?? "GET",
            headers,
            body: typeof init?.body === "string" ? init.body : null
        });
        const responseBody = responses.shift();
        return jsonResponse({ ok: true, data: responseBody });
    };
    const client = createPlaytestControlApiRunClient({
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "private-service-token",
        actor: "playtest-runtime",
        sessionRole: "root",
        fetcher
    });

    const sessionWithGameRepository: PlaytestMcpSession = {
        ...SESSION,
        repositoryRoot: "/Users/test/RacingGame"
    };
    const capabilities = await client.getCapabilities(sessionWithGameRepository, WORKSPACE);
    assert.deepEqual(capabilities, readyPlaytestingCapabilities(WORKSPACE));
    const launch = visualLaunchRequest({
        requestId: "client-request-1"
    });
    const started = await client.startRun(sessionWithGameRepository, launch);
    assert.deepEqual(started, {
        batchId: "batch-1",
        assignmentCount: 1,
        assignmentIds: ["a-0001"],
        sessions: [{ assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-1", "a-0001") }],
        createdAt: "2026-10-10T00:00:00Z",
        status: "running"
    });
    const recovered = await client.lookupRunByRequest(sessionWithGameRepository, WORKSPACE, launch.requestId);
    assert.equal(recovered.state, "accepted");
    assert.equal(recovered.batchId, "batch-1");
    assert.deepEqual(recovered.assignmentIds, ["a-0001"]);
    assert.deepEqual(recovered.sessions, [{ assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-1", "a-0001") }]);
    const listed = await client.listActiveRuns(sessionWithGameRepository, WORKSPACE);
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0]?.sessions, [{ assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-1", "a-0001") }]);
    const status = await client.waitForRun(sessionWithGameRepository, WORKSPACE, "batch-1", 100);
    assert.equal(status.status, "completed");
    const cancellation = await client.cancelRun(sessionWithGameRepository, WORKSPACE, "batch-1");
    assert.deepEqual(cancellation, {
        batchId: "batch-1",
        cancellationRequested: false
    });

    assert.equal(calls.length, 6);
    assert.equal(calls[0]!.url, "http://127.0.0.1:4101/control/operations/playtesting/capabilities");
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]!.body!), { workspaceId: WORKSPACE });
    assert.equal(calls[1]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[1]!.body!), { launchRequest: launch });
    for (const call of calls) {
        assert.equal(call.headers.get("authorization"), "Bearer private-service-token");
        assert.equal(call.headers.get("x-autodev-actor"), "playtest-runtime");
        const session = JSON.parse(Buffer.from(call.headers.get("x-autodev-playtest-session")!, "base64url").toString("utf8"));
        assert.deepEqual(session, SESSION);
        assert.equal(new URL(call.url).hostname, "127.0.0.1");
    }
    assert.equal(calls[2]!.url, "http://127.0.0.1:4101/control/operations/playtesting/lookupRequest");
    assert.equal(calls[2]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[2]!.body!), { workspaceId: WORKSPACE, requestId: "client-request-1" });
    assert.equal(calls[3]!.url, "http://127.0.0.1:4101/control/operations/playtesting/activeRuns");
    assert.equal(calls[3]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[3]!.body!), { workspaceId: WORKSPACE });
    assert.equal(calls[4]!.url, "http://127.0.0.1:4101/control/operations/playtesting/wait");
    assert.equal(calls[4]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[4]!.body!), { workspaceId: WORKSPACE, batchId: "batch-1", waitMs: 100 });
    assert.equal(calls[5]!.url, "http://127.0.0.1:4101/control/operations/playtesting/cancel");
    assert.equal(calls[5]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[5]!.body!), { workspaceId: WORKSPACE, batchId: "batch-1" });
});

test("Playtest Control API client delegates requestId validation to the canonical operation", async () => {
    const calls: Array<{ url: string; body: string | null }> = [];
    const client = createPlaytestControlApiRunClient({
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "private-service-token",
        actor: "playtest-runtime",
        sessionRole: "root",
        fetcher: async (input, init) => {
            calls.push({
                url: String(input),
                body: typeof init?.body === "string" ? init.body : null
            });
            return jsonResponse(
                {
                    ok: false,
                    error: { code: "invalid_request", message: "requestId is invalid." }
                },
                400
            );
        }
    });

    await assert.rejects(client.lookupRunByRequest(SESSION, WORKSPACE, "invalid request id"), PlaytestMcpValidationError);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "http://127.0.0.1:4101/control/operations/playtesting/lookupRequest");
    assert.deepEqual(JSON.parse(calls[0]!.body!), { workspaceId: WORKSPACE, requestId: "invalid request id" });
});

test("Playtest Control API rejects incomplete or duplicated session references", async () => {
    const client = createPlaytestControlApiRunClient({
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "private-service-token",
        actor: "playtest-runtime",
        sessionRole: "root",
        fetcher: async () =>
            jsonResponse({
                ok: true,
                data: {
                    batchId: "batch-invalid",
                    assignmentCount: 2,
                    assignmentIds: ["a-0001", "a-0002"],
                    sessions: [
                        { assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-invalid", "a-0001") },
                        { assignmentId: "a-0002", episodeId: playtestVisualEpisodeRecordId("batch-invalid", "a-0001") }
                    ],
                    createdAt: "2026-10-10T00:00:00.000Z",
                    status: "running"
                }
            })
    });
    await assert.rejects(
        client.startRun(
            SESSION,
            visualLaunchRequest({
                requestId: "duplicate-session-references"
            })
        ),
        PlaytestMcpUnavailableError
    );
});

test("Playtest Control API requires the canonical visual episode ID", async () => {
    const client = createPlaytestControlApiRunClient({
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "private-service-token",
        actor: "playtest-runtime",
        sessionRole: "root",
        fetcher: async () =>
            jsonResponse({
                ok: true,
                data: {
                    batchId: "batch-invalid",
                    assignmentCount: 1,
                    assignmentIds: ["a-0001"],
                    sessions: [{ assignmentId: "a-0001", episodeId: "episode-unrelated" }],
                    createdAt: "2026-10-10T00:00:00.000Z",
                    status: "running"
                }
            })
    });
    await assert.rejects(
        client.startRun(
            SESSION,
            visualLaunchRequest({
                requestId: "unrelated-session-reference"
            })
        ),
        PlaytestMcpUnavailableError
    );
});

test("Playtest Control API rejects malformed active-session rows without throwing", async () => {
    const client = createPlaytestControlApiRunClient({
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "private-service-token",
        actor: "playtest-runtime",
        sessionRole: "root",
        fetcher: async () =>
            jsonResponse({
                ok: true,
                data: {
                    runs: [
                        {
                            batchId: "batch-invalid",
                            assignmentCount: 1,
                            createdAt: "2026-10-10T00:00:00.000Z",
                            sessions: [null],
                            status: {
                                batchId: "batch-invalid",
                                status: "running",
                                cancellationReason: null,
                                result: null,
                                error: null
                            }
                        }
                    ]
                }
            })
    });
    await assert.rejects(async () => client.listActiveRuns(SESSION, WORKSPACE), PlaytestMcpUnavailableError);
});

test("analyst listing and dispatch use their canonical operations", async () => {
    const analystSession: PlaytestMcpSession = {
        ...SESSION,
        role: PLAYTESTS_ANALYST_ROLE
    };
    const status = {
        schema: CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
        workspaceId: WORKSPACE,
        runs: []
    };
    const statusRequests: string[] = [];
    const analystClient = createPlaytestControlApiRunClient({
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "analyst-service-token",
        actor: "playtest-runtime",
        sessionRole: PLAYTESTS_ANALYST_ROLE,
        fetcher: async (input) => {
            statusRequests.push(String(input));
            return jsonResponse({ ok: true, data: status });
        }
    });
    assert.deepEqual(await analystClient.listAnalystReviewRuns(analystSession, WORKSPACE), { runs: [] });
    assert.match(statusRequests[0]!, /\/control\/operations\/playtesting\/listAnalystReviewRuns\?workspaceId=fixture%2Fgame$/u);

    const operatorSession: PlaytestMcpSession = {
        ...SESSION,
        role: "operator"
    };
    const dispatch = {
        schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
        operation: "dispatch",
        workspaceId: WORKSPACE,
        requested: 1,
        packets: [],
        receipts: [{ episodeId: "episode-1", batchId: null, reason: "packet-unavailable", detail: "No packet could be prepared." }],
        budget: [],
        analysis: null
    };
    let dispatchRequest: { url: string; body: unknown; authorization: string | null } | null = null;
    const operatorClient = createPlaytestControlApiRunClient({
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "operator-service-token",
        actor: "playtest-runtime",
        sessionRole: "operator",
        fetcher: async (input, init) => {
            dispatchRequest = {
                url: String(input),
                body: JSON.parse(String(init?.body ?? "null")) as unknown,
                authorization: new Headers(init?.headers).get("authorization")
            };
            return jsonResponse({ ok: true, data: dispatch });
        }
    });
    assert.deepEqual(await operatorClient.dispatchAnalystReview(operatorSession, WORKSPACE, ["episode-1"]), {
        run: null,
        packets: [],
        receipts: dispatch.receipts,
        budget: []
    });
    assert.deepEqual(dispatchRequest, {
        url: "http://127.0.0.1:4101/control/operations/playtesting/dispatchAnalystReview",
        body: { workspaceId: WORKSPACE, episodeIds: ["episode-1"] },
        authorization: "Bearer operator-service-token"
    });

    // The run owner's reason for refusing a selection reaches the caller.
    const refusingClient = createPlaytestControlApiRunClient({
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "operator-service-token",
        actor: "playtest-runtime",
        sessionRole: "operator",
        fetcher: async () =>
            jsonResponse(
                {
                    ok: false,
                    error: {
                        code: "playtest_analysis_selection_invalid",
                        message: "A discovery review covers between 1 and 4 distinct sessions."
                    }
                },
                400
            )
    });
    await assert.rejects(
        async () => refusingClient.dispatchAnalystReview(operatorSession, WORKSPACE, ["episode-1", "episode-1"]),
        (error: unknown) => error instanceof PlaytestAnalysisSelectionError && /between 1 and 4 distinct sessions/u.test(error.message)
    );
});

test("Playtest Control API client fails closed for non-loopback URLs and incomplete host credentials", () => {
    assert.throws(
        () =>
            createPlaytestControlApiRunClient({
                baseUrl: "https://api.example.com",
                serviceToken: "token",
                actor: "playtest-runtime",
                sessionRole: "root"
            }),
        /loopback/u
    );
    const configured = playtestControlApiRunClientFromEnvironment({
        AUTODEV_CONTROL_API_BASE_URL: "http://127.0.0.1:4101",
        AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "token",
        AUTODEV_PLAYTEST_CONTROL_API_ACTOR: "playtest-runtime",
        AUTODEV_PLAYTEST_CONTROL_API_ROLE: "root",
        AUTODEV_PLAYTEST_ROLE: "root"
    });
    assert.ok(configured);
    assert.equal(typeof configured.startRun, "function");
    assert.throws(
        () =>
            playtestControlApiRunClientFromEnvironment({
                AUTODEV_CONTROL_API_BASE_URL: "http://127.0.0.1:4101",
                AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "token",
                AUTODEV_PLAYTEST_CONTROL_API_ACTOR: "playtest-runtime",
                AUTODEV_PLAYTEST_CONTROL_API_ROLE: "root"
            }),
        PlaytestMcpUnavailableError
    );
});

test("analyst MCP setup does not require a Control API run-control credential", () => {
    assert.equal(
        playtestControlApiRunClientFromEnvironment({
            AUTODEV_PLAYTEST_ROLE: PLAYTESTS_ANALYST_ROLE
        }),
        null
    );
    assert.throws(
        () =>
            playtestControlApiRunClientFromEnvironment({
                AUTODEV_PLAYTEST_ROLE: PLAYTESTS_ANALYST_ROLE,
                AUTODEV_PLAYTEST_CONTROL_API_ROLE: "root"
            }),
        /does not match/u
    );
});

test("controlApiBaseUrl and playtestControlApiRunClientFromEnvironment validate client ports and bracket IPv6 hosts", async () => {
    assert.equal(controlApiBaseUrl({}), "http://127.0.0.1:4101");
    assert.equal(controlApiBaseUrl({ AUTODEV_CONTROL_API_BASE_URL: "http://127.0.0.1:4999" }), "http://127.0.0.1:4999");
    assert.equal(controlApiBaseUrl({ AUTODEV_CONTROL_API_LISTEN_PORT: "1" }), "http://127.0.0.1:1");
    assert.equal(controlApiBaseUrl({ AUTODEV_CONTROL_API_LISTEN_PORT: "65535" }), "http://127.0.0.1:65535");
    assert.equal(controlApiBaseUrl({ AUTODEV_CONTROL_API_LISTEN_HOST: "::1", AUTODEV_CONTROL_API_LISTEN_PORT: "4202" }), "http://[::1]:4202");
    assert.equal(controlApiBaseUrl({ AUTODEV_CONTROL_API_LISTEN_HOST: "[::1]", AUTODEV_CONTROL_API_LISTEN_PORT: "4202" }), "http://[::1]:4202");
    assert.throws(() => controlApiBaseUrl({ AUTODEV_CONTROL_API_LISTEN_PORT: "0" }), RangeError);
    assert.throws(() => controlApiBaseUrl({ AUTODEV_CONTROL_API_LISTEN_PORT: "65536" }), RangeError);
    assert.throws(() => controlApiBaseUrl({ AUTODEV_CONTROL_API_LISTEN_PORT: "abc" }), RangeError);

    const requestedUrls: string[] = [];
    const ipv6Client = playtestControlApiRunClientFromEnvironment(
        {
            AUTODEV_CONTROL_API_LISTEN_HOST: "::1",
            AUTODEV_CONTROL_API_LISTEN_PORT: "4202",
            AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "token",
            AUTODEV_PLAYTEST_CONTROL_API_ACTOR: "playtest-runtime",
            AUTODEV_PLAYTEST_CONTROL_API_ROLE: "root",
            AUTODEV_PLAYTEST_ROLE: "root"
        },
        async (input) => {
            requestedUrls.push(String(input));
            return jsonResponse({ ok: true, data: { runs: [] } });
        }
    );
    assert.ok(ipv6Client);
    await ipv6Client.listActiveRuns(
        {
            workspaceId: "owner/game",
            actor: "playtest-runtime",
            role: "root"
        },
        "owner/game"
    );
    assert.equal(requestedUrls.length, 1);
    assert.ok(requestedUrls[0]?.startsWith("http://[::1]:4202/"));

    assert.throws(
        () =>
            playtestControlApiRunClientFromEnvironment({
                AUTODEV_CONTROL_API_LISTEN_HOST: "::1",
                AUTODEV_CONTROL_API_LISTEN_PORT: "0",
                AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "token",
                AUTODEV_PLAYTEST_CONTROL_API_ACTOR: "playtest-runtime",
                AUTODEV_PLAYTEST_CONTROL_API_ROLE: "root",
                AUTODEV_PLAYTEST_ROLE: "root"
            }),
        RangeError
    );
});

test("Playtest Control API client converts typed authorization errors without leaking responses", async () => {
    const fetcher: typeof fetch = async () =>
        jsonResponse(
            {
                error: {
                    code: "autodev_control_playtesting_forbidden",
                    message: "The trusted playtest session is not authorized for this workspace."
                }
            },
            403
        );
    const client = createPlaytestControlApiRunClient({
        baseUrl: "http://localhost:4101",
        serviceToken: "token",
        actor: "playtest-runtime",
        sessionRole: "root",
        fetcher
    });
    await assert.rejects(client.waitForRun(SESSION, WORKSPACE, "batch-1", 0), PlaytestMcpAuthorizationError);
});

test("Playtest Control API client preserves requestId conflicts as non-retryable conflicts", async () => {
    const client = createPlaytestControlApiRunClient({
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "token",
        actor: "playtest-runtime",
        sessionRole: "root",
        fetcher: async () =>
            jsonResponse(
                {
                    error: {
                        code: "autodev_control_playtesting_request_id_conflict",
                        message: "This requestId is already bound to another payload."
                    }
                },
                409
            )
    });
    await assert.rejects(
        client.startRun(
            SESSION,
            visualLaunchRequest({
                requestId: "conflicting-request-1"
            })
        ),
        PlaytestMcpConflictError
    );
});

test("Playtesting MCP delegates run lifecycle through the authenticated shared Control API owner", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "playtesting-remote-owner-"));
    mkdirSync(path.join(root, "artifacts"), { recursive: true });
    const repositoryRoot = path.join(root, "repo");
    mkdirSync(path.join(repositoryRoot, "config"), { recursive: true });
    writeFileSync(
        path.join(repositoryRoot, "config", "workspaces.json"),
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: [{ id: WORKSPACE, baseBranch: "main", enabled: true, agentRoles: null }]
        }),
        "utf8"
    );
    const oldToken = process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
    const oldActor = process.env.AUTODEV_PLAYTEST_CONTROL_API_ACTOR;
    const oldRole = process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE;
    const token = "scoped-token-for-mcp-test";
    const actor = "playtester-agent";
    process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN = token;
    process.env.AUTODEV_PLAYTEST_CONTROL_API_ACTOR = actor;
    process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE = "root";
    const session: PlaytestMcpSession = {
        workspaceId: WORKSPACE,
        role: "root",
        actor,
        taskId: "task-remote-1",
        runId: "run-remote-1"
    };
    const delegated: unknown[] = [];
    let capabilitiesHttpResponse = "";
    const runOwner: PlaytestRunControl = {
        getCapabilities: async (_receivedSession, workspaceId) => readyPlaytestingCapabilities(workspaceId),
        async startRun(receivedSession, request) {
            delegated.push({ operation: "start", session: receivedSession, request });
            return {
                batchId: "batch-remote-1",
                assignmentCount: request.limits.episodeCount,
                assignmentIds: ["a-0001"],
                sessions: [{ assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-remote-1", "a-0001") }],
                createdAt: "2026-10-10T00:00:00.000Z",
                status: "running"
            };
        },
        async lookupRunByRequest(_receivedSession, _workspaceId, requestId) {
            return {
                requestId,
                state: "not-found",
                batchId: null,
                assignmentCount: null,
                assignmentIds: [],
                sessions: [],
                createdAt: null,
                status: null
            };
        },
        listActiveRuns(receivedSession, workspaceId) {
            delegated.push({
                operation: "list",
                session: receivedSession,
                workspaceId
            });
            return [
                {
                    batchId: "batch-remote-1",
                    assignmentCount: 1,
                    createdAt: "2026-10-10T00:00:00.000Z",
                    sessions: [{ assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-remote-1", "a-0001") }],
                    status: {
                        batchId: "batch-remote-1",
                        status: "running",
                        cancellationReason: null,
                        result: null,
                        error: null
                    }
                }
            ];
        },
        async waitForRun(receivedSession, workspaceId, batchId, waitMs) {
            delegated.push({
                operation: "wait",
                session: receivedSession,
                workspaceId,
                batchId,
                waitMs
            });
            return {
                batchId,
                status: "completed",
                cancellationReason: null,
                result: { episodeId: "episode-remote-1", outcome: "win" },
                error: null
            };
        },
        cancelRun(receivedSession, workspaceId, batchId) {
            delegated.push({
                operation: "cancel",
                session: receivedSession,
                workspaceId,
                batchId
            });
            return { batchId, cancellationRequested: true };
        }
    };
    const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const requestBody = typeof init?.body === "string" ? init.body : "";
        const request = Object.assign(Readable.from(requestBody.length === 0 ? [] : [requestBody]), {
            method: init?.method ?? "GET",
            url: url.pathname + url.search,
            headers: Object.fromEntries(new Headers(init?.headers).entries())
        }) as IncomingMessage;
        const response = responseRecorder();
        const handled = await didHandleControlApiRequest(request, response as unknown as ServerResponse, url.pathname, {
            repositoryRoot,
            playtestingRunControl: runOwner
        });
        assert.equal(handled, true);
        if (url.pathname.endsWith("/capabilities")) {
            capabilitiesHttpResponse = `${response.statusCode} ${response.body}`;
        }
        return Response.json(JSON.parse(response.body || "{}"), {
            status: response.statusCode
        });
    };
    try {
        const runControl = createPlaytestControlApiRunClient({
            baseUrl: "http://127.0.0.1:4101",
            serviceToken: token,
            actor,
            sessionRole: "root",
            fetcher
        });
        await assert.rejects(async () => runControl.getCapabilities({ ...session, role: "operator" }, WORKSPACE), PlaytestMcpAuthorizationError);
        const artifacts = new PlaytestArtifactStore({
            workspaceId: WORKSPACE,
            rootDirectory: path.join(root, "artifacts")
        });
        const mcp = createPlaytestMcpServer({
            sessionProvider: { current: () => session },
            artifactStoreForWorkspace: () => artifacts,
            playtestRunControl: runControl
        });
        const tool = (name: string) => (mcp as any)._registeredTools[name].handler;

        const capabilitiesResponse = await tool("playtest.capabilities")({
            workspaceId: WORKSPACE
        });
        const capabilityRevision = JSON.parse(capabilitiesResponse.content[0].text).capabilityRevision as string;
        assert.match(capabilitiesHttpResponse, /^200 /u);
        const runResponse = await tool("playtest.run")({
            launchRequest: visualLaunchRequest({
                capabilityRevision
            })
        });
        const run = JSON.parse(runResponse.content[0].text);
        assert.deepEqual(run, {
            batchId: "batch-remote-1",
            assignmentCount: 1,
            assignmentIds: ["a-0001"],
            sessions: [{ assignmentId: "a-0001", episodeId: playtestVisualEpisodeRecordId("batch-remote-1", "a-0001") }],
            createdAt: "2026-10-10T00:00:00.000Z",
            status: "running"
        });

        const activeResponse = await tool("playtest.activeRuns")({});
        assert.equal(activeResponse.isError, undefined, activeResponse.content[0].text);
        assert.equal(JSON.parse(activeResponse.content[0].text).runs.length, 1);

        const waitResponse = await tool("playtest.wait")({
            batchId: run.batchId,
            waitMs: 5
        });
        assert.equal(JSON.parse(waitResponse.content[0].text).result.episodeId, "episode-remote-1");

        const cancelResponse = await tool("playtest.cancel")({
            batchId: run.batchId
        });
        assert.equal(JSON.parse(cancelResponse.content[0].text).cancellationRequested, true, cancelResponse.content[0].text);

        assert.deepEqual(
            delegated.map((entry) => (entry as { operation: string }).operation),
            ["start", "list", "wait", "cancel"]
        );
        for (const entry of delegated) {
            assert.deepEqual((entry as { session: PlaytestMcpSession }).session, session);
        }
    } finally {
        if (oldToken === undefined) delete process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
        else process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN = oldToken;
        if (oldActor === undefined) delete process.env.AUTODEV_PLAYTEST_CONTROL_API_ACTOR;
        else process.env.AUTODEV_PLAYTEST_CONTROL_API_ACTOR = oldActor;
        if (oldRole === undefined) delete process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE;
        else process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE = oldRole;
        rmSync(root, { recursive: true, force: true });
    }
});
