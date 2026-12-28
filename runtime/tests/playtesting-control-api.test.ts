import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    PLAYTEST_LAUNCH_LOG_MEDIA_TYPE,
    PLAYTESTS_ANALYST_ROLE
} from "@simulatorlife/autodev-core";

import {
    defaultPlaytestingRepositoryReadiness,
    didHandlePlaytestingControlApiRequest,
    type PlaytestingControlRepository,
    startDefaultPlaytestingRepositoryWarmup
} from "../src/control-api/playtesting.ts";
import { didHandleControlApiRequest, warmupDefaultPlaytestingRepository } from "../src/control-api/request-handler.ts";
import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import {
    type PlaytestAnalystDispatchPacket,
    type PlaytestAnalystReviewDispatch,
    type PlaytestAnalystReviewRun,
    type PlaytestMcpSession,
    type PlaytestRunCapabilities,
    type PlaytestRunControl
} from "../src/playtesting/run-control.ts";
import { installControlApiCredential, responseRecorder } from "./support/control-api-harness.ts";
import { readyPlaytestingCapabilities } from "./support/playtesting-grant.ts";
import { visualLaunchRequest } from "./support/playtesting-launch.ts";

const WORKSPACE = "fixture/game";

function request(url: string): IncomingMessage {
    return Object.assign(Readable.from([]), {
        method: "GET",
        url,
        headers: { host: "127.0.0.1" }
    }) as IncomingMessage;
}

function catalog() {
    return {
        status: "valid" as const,
        workspaces: [
            {
                id: WORKSPACE,
                baseBranch: "main",
                enabled: true,
                agentRoles: null
            }
        ]
    };
}

function readRepository(overrides: Partial<PlaytestingControlRepository> = {}): PlaytestingControlRepository {
    const empty = async () => ({ rows: [], total: 0, nextCursor: null });
    return {
        listBatches: empty,
        listEpisodes: empty,
        listFindings: empty,
        listHumanStudies: empty,
        listReviews: empty,
        getEpisode: async () => null,
        getBatch: async () => null,
        getLatestDiscoveryReviewForEpisode: async () => null,
        ...overrides
    } as unknown as PlaytestingControlRepository;
}

function runRequest(url: string, body?: unknown): IncomingMessage {
    const chunks = body === undefined ? [] : [JSON.stringify(body)];
    return Object.assign(Readable.from(chunks), {
        method: "POST",
        url,
        headers:
            body === undefined
                ? { host: "127.0.0.1" }
                : {
                      host: "127.0.0.1",
                      "content-type": "application/json"
                  }
    }) as IncomingMessage;
}

function runControlFixture(calls: unknown[] = []): PlaytestRunControl & Partial<PlaytestAnalystReviewDispatch> {
    const launchReceipts = new Map<
        string,
        {
            readonly batchId: string;
            readonly assignmentCount: number;
            readonly assignmentIds: readonly string[];
            readonly sessions: readonly {
                readonly assignmentId: string;
                readonly episodeId: string;
            }[];
            readonly createdAt: string;
            readonly status: "running";
        }
    >();
    return {
        getCapabilities: async (session, workspaceId): Promise<PlaytestRunCapabilities> => {
            calls.push({ operation: "capabilities", session, workspaceId });
            return readyPlaytestingCapabilities(workspaceId, {
                session: {
                    actor: session.actor,
                    role: session.role,
                    isOperatorAuthenticated: session.operatorAuthenticated === true,
                    canStartRuns: session.role !== "control-viewer"
                }
            });
        },
        startRun: async (session, payload) => {
            calls.push({ operation: "start", session, request: payload });
            const assignmentCount = payload.limits.episodeCount;
            const receipt = {
                batchId: "batch-run-1",
                assignmentCount,
                assignmentIds: Array.from({ length: assignmentCount }, (_, index) => `a-${String(index + 1).padStart(4, "0")}`),
                sessions: Array.from({ length: assignmentCount }, (_, index) => ({
                    assignmentId: `a-${String(index + 1).padStart(4, "0")}`,
                    episodeId: `batch-run-1.a-${String(index + 1).padStart(4, "0")}`
                })),
                createdAt: "2026-10-15T00:00:00.000Z",
                status: "running" as const
            };
            launchReceipts.set(payload.requestId, receipt);
            return receipt;
        },
        async lookupRunByRequest(_session, _workspaceId, requestId) {
            calls.push({ operation: "request-lookup", requestId });
            const receipt = launchReceipts.get(requestId);
            return {
                requestId,
                state: receipt ? "accepted" : "not-found",
                batchId: receipt?.batchId ?? null,
                assignmentCount: receipt?.assignmentCount ?? null,
                assignmentIds: receipt?.assignmentIds ?? [],
                sessions: receipt?.sessions ?? [],
                createdAt: receipt?.createdAt ?? null,
                status: receipt?.status ?? null
            };
        },
        listAnalystReviewRuns: (session, workspaceId) => {
            calls.push({ operation: "analyst-status", session, workspaceId });
            return Promise.resolve({ runs: [] });
        },
        dispatchAnalystReview: async (session, workspaceId, episodeIds) => {
            calls.push({
                operation: "analyst-dispatch",
                session,
                workspaceId,
                episodeIds: [...episodeIds]
            });
            const packets = episodeIds.map(
                (episodeId, index) =>
                    ({
                        episodeId,
                        batchId: "batch-1",
                        packet: {
                            packetId: index === 0 ? "packet-a" : `packet-${index + 1}`
                        },
                        artifact: {
                            artifactId: `artifact-${index + 1}`,
                            sha256: "a".repeat(64),
                            bytes: 1,
                            mediaType: "application/json"
                        }
                    }) as unknown as PlaytestAnalystDispatchPacket
            );
            const run = {
                analysisId: "analysis-1",
                workspaceId,
                analysisKind: "discovery",
                status: "running",
                createdAt: "2026-10-14T00:00:00.000Z",
                finishedAt: null,
                requestedEpisodeIds: [...episodeIds],
                packets: packets.map((packet) => ({
                    episodeId: packet.episodeId,
                    batchId: packet.batchId,
                    packetId: packet.packet.packetId
                })),
                receipts: [],
                budget: [],
                reviews: [],
                error: null
            } satisfies PlaytestAnalystReviewRun;
            return {
                run,
                packets,
                receipts: [],
                budget: []
            };
        },
        listActiveRuns: (session, workspaceId) => {
            calls.push({ operation: "list", session, workspaceId });
            return [
                {
                    batchId: "batch-run-1",
                    assignmentCount: 1,
                    createdAt: "2026-10-10T00:00:00.000Z",
                    sessions: [{ assignmentId: "a-0001", episodeId: "batch-run-1.a-0001" }],
                    status: {
                        batchId: "batch-run-1",
                        status: "running",
                        cancellationReason: null,
                        result: null,
                        error: null
                    }
                }
            ];
        },
        cancelRun: (session, workspaceId, batchId) => {
            calls.push({ operation: "cancel", session, workspaceId, batchId });
            return { batchId, cancellationRequested: true };
        },
        waitForRun: async (session, workspaceId, batchId, waitMs) => {
            calls.push({ operation: "wait", session, workspaceId, batchId, waitMs });
            return {
                batchId,
                status: "completed",
                cancellationReason: null,
                result: {
                    batchId: "batch-run-1",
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
            };
        }
    };
}

test("default Playtesting media reads share and reuse schema initialization", async (t) => {
    let isFailSchemaInitialization = true;
    const clickHouseCalls: { query: string; workspaceId: string | null }[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = new URL(String(input));
        const query = url.searchParams.get("query") ?? "";
        clickHouseCalls.push({
            query,
            workspaceId: url.searchParams.get("param_workspaceId")
        });
        if (isFailSchemaInitialization && /^(?:CREATE TABLE|ALTER TABLE)/iu.test(query.trim())) {
            return new Response("ClickHouse unavailable", { status: 503 });
        }
        return new Response(query.toLowerCase().includes("count(") ? '{"total":"0"}\n' : "", { status: 200 });
    });

    const callDefaultRepository = async () => {
        const url = `/control/playtesting/episodes/episode-1/media/frame-1?workspaceId=${encodeURIComponent(WORKSPACE)}`;
        const response = responseRecorder();
        await didHandlePlaytestingControlApiRequest(
            request(url),
            response as unknown as ServerResponse,
            new URL(url, "http://127.0.0.1").pathname,
            { actor: "console-viewer", role: "viewer" },
            { readWorkspaceCatalog: catalog }
        );
        return {
            status: response.statusCode,
            body: JSON.parse(response.body ?? "{}") as Record<string, unknown>
        };
    };
    const initializing = await callDefaultRepository();
    assert.equal(initializing.status, 503);
    assert.equal((initializing.body.error as { code: string }).code, "autodev_control_playtesting_source_initializing");
    await assert.rejects(warmupDefaultPlaytestingRepository());

    assert.equal(defaultPlaytestingRepositoryReadiness(), "unavailable");
    const failedSchemaCallCount = clickHouseCalls.filter((statement) => /^(?:CREATE TABLE|ALTER TABLE)/iu.test(statement.query.trim())).length;
    const unavailableRead = await callDefaultRepository();
    assert.equal(unavailableRead.status, 503);
    assert.equal((unavailableRead.body.error as { code: string }).code, "autodev_control_playtesting_source_unavailable");
    assert.equal(
        clickHouseCalls.filter((statement) => /^(?:CREATE TABLE|ALTER TABLE)/iu.test(statement.query.trim())).length,
        failedSchemaCallCount,
        "a viewer resource read must not restart failed schema DDL"
    );

    isFailSchemaInitialization = false;
    startDefaultPlaytestingRepositoryWarmup();
    assert.equal(defaultPlaytestingRepositoryReadiness(), "initializing");
    await warmupDefaultPlaytestingRepository();

    const reviews = await callDefaultRepository();

    assert.equal(reviews.status, 404);
    assert.equal((reviews.body.error as { code: string }).code, "autodev_control_playtesting_frame_not_found");
    const schemaCalls = clickHouseCalls.filter((statement) => /^(?:CREATE TABLE|ALTER TABLE)/iu.test(statement.query.trim()));
    assert.ok(schemaCalls.length > 0, "the explicit retry provisions the Data schema");
    const schemaCallCount = schemaCalls.length;
    const repeated = await callDefaultRepository();
    assert.equal(repeated.status, 404);
    assert.equal((repeated.body.error as { code: string }).code, "autodev_control_playtesting_frame_not_found");
    assert.equal(
        clickHouseCalls.filter((statement) => /^(?:CREATE TABLE|ALTER TABLE)/iu.test(statement.query.trim())).length,
        schemaCallCount,
        "later reads reuse the successfully initialized schema"
    );
});

test("canonical Playtesting operations preserve authenticated actor and workspace policy", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-playtesting-operation-api-"));
    const workspaceRoot = path.join(root, "repo", "config");
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(
        path.join(workspaceRoot, "workspaces.json"),
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: [{ id: WORKSPACE, baseBranch: "main", enabled: true, agentRoles: null }]
        }),
        "utf8"
    );
    const environmentBefore = {
        repositoryRoot: process.env.AUTODEV_REPO_ROOT
    };
    const token = "p".repeat(64);
    const restoreCredential = installControlApiCredential({ token, viewers: "canonical-viewer", operators: "canonical-operator" });
    process.env.AUTODEV_REPO_ROOT = path.join(root, "repo");

    const calls: Array<{ readonly operation: string; readonly actor: string; readonly role: string; readonly workspaceId: string }> = [];
    let cancelCalls = 0;
    const basePlaytestingRunControl = runControlFixture();
    const playtestingRunControl = {
        ...basePlaytestingRunControl,
        getCapabilities: async (session: { readonly actor: string; readonly role: string }, workspaceId: string) => {
            calls.push({ operation: "capabilities", actor: session.actor, role: session.role, workspaceId });
            return basePlaytestingRunControl.getCapabilities(session as PlaytestMcpSession, workspaceId);
        },
        listActiveRuns: async (session: { readonly actor: string; readonly role: string }, workspaceId: string) => {
            calls.push({ operation: "list", actor: session.actor, role: session.role, workspaceId });
            return [{ batchId: "batch-operation-1" }];
        },
        cancelRun: async () => {
            cancelCalls += 1;
            return null as never;
        }
    } as unknown as PlaytestRunControl;

    const invoke = async (
        url: string,
        actor?: string,
        body?: unknown
    ): Promise<{ readonly status: number; readonly headers: Record<string, string | number>; readonly body: Record<string, unknown> }> => {
        const headers = {
            host: "127.0.0.1",
            ...(actor !== undefined && {
                authorization: `Bearer ${token}`,
                "x-autodev-actor": actor
            }),
            ...(body !== undefined && { "content-type": "application/json" })
        };
        const incoming = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
            method: "POST",
            url,
            headers
        }) as IncomingMessage;
        const response = responseRecorder();
        await didHandleControlApiRequest(incoming, response as unknown as ServerResponse, new URL(url, "http://127.0.0.1").pathname, {
            repositoryRoot: path.join(root, "repo"),
            playtestingRunControl
        });
        return {
            status: response.statusCode,
            headers: response.headers,
            body: JSON.parse(response.body ?? "{}") as Record<string, unknown>
        };
    };

    try {
        const capabilitiesPath = "/control/operations/playtesting/capabilities";
        const activeRunsPath = "/control/operations/playtesting/activeRuns";
        const unauthenticatedCapabilities = await invoke(capabilitiesPath, undefined, { workspaceId: WORKSPACE });
        assert.equal(unauthenticatedCapabilities.status, 401);

        const capabilities = await invoke(capabilitiesPath, "canonical-viewer", { workspaceId: WORKSPACE });
        assert.equal(capabilities.status, 200);
        assert.equal(capabilities.headers["cache-control"], "no-store");
        const capabilityData = capabilities.body.data as Record<string, unknown>;
        assert.equal(capabilityData.workspaceId, WORKSPACE);
        assert.equal(capabilityData.operatorActionsAvailable, false);
        assert.equal(calls.length, 1);
        assert.match(calls[0]!.actor, /^control-api:[a-f0-9]{64}$/u);
        assert.equal(calls[0]!.role, "control-viewer");
        assert.equal(calls[0]!.workspaceId, WORKSPACE);

        const unauthenticatedRuns = await invoke(activeRunsPath, undefined, { workspaceId: WORKSPACE });
        assert.equal(unauthenticatedRuns.status, 401);

        const read = await invoke(activeRunsPath, "canonical-viewer", { workspaceId: WORKSPACE });
        assert.equal(read.status, 200);
        assert.equal(read.headers["cache-control"], "no-store");
        assert.deepEqual(read.body.data, { runs: [{ batchId: "batch-operation-1" }] });
        assert.equal(calls.length, 2);
        assert.equal(calls[1]!.operation, "list");
        assert.match(calls[1]!.actor, /^control-api:[a-f0-9]{64}$/u);
        assert.equal(calls[1]!.role, "control-viewer");
        assert.equal(calls[1]!.workspaceId, WORKSPACE);

        // An unregistered workspace is the caller's error: a typed 404, not a server failure.
        for (const operationPath of [activeRunsPath, capabilitiesPath]) {
            const crossWorkspace = await invoke(operationPath, "canonical-viewer", { workspaceId: "other/game" });
            assert.equal(crossWorkspace.status, 404, operationPath);
            assert.equal((crossWorkspace.body.error as { code?: string }).code, "autodev_control_playtesting_workspace_not_found");
        }
        assert.equal(calls.length, 2, "unconfigured workspaces are rejected before run-control access");

        const mutation = await invoke("/control/operations/playtesting/cancel", "canonical-viewer", {
            workspaceId: WORKSPACE,
            batchId: "batch-operation-1"
        });
        assert.equal(mutation.status, 403);
        assert.equal(cancelCalls, 0, "canonical read-only gateway policy blocks viewer mutation before the handler");
    } finally {
        restoreCredential();
        if (environmentBefore.repositoryRoot === undefined) delete process.env.AUTODEV_REPO_ROOT;
        else process.env.AUTODEV_REPO_ROOT = environmentBefore.repositoryRoot;
        rmSync(root, { recursive: true, force: true });
    }
});

test("Playtesting run credentials cannot authorize analyst dispatch", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-playtesting-scoped-api-"));
    const workspaceRoot = path.join(root, "repo", "config");
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(
        path.join(workspaceRoot, "workspaces.json"),
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: [{ id: WORKSPACE, baseBranch: "main", enabled: true, agentRoles: null }]
        }),
        "utf8"
    );
    const environmentKeys = [
        "AUTODEV_CONTROL_API_VIEWERS",
        "AUTODEV_CONTROL_API_OPERATORS",
        "AUTODEV_PLAYTEST_CONTROL_API_TOKEN",
        "AUTODEV_PLAYTEST_CONTROL_API_ACTOR",
        "AUTODEV_PLAYTEST_CONTROL_API_ROLE",
        "AUTODEV_OPENLIT_SECRET_FILE",
        "AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN"
    ] as const;
    const previous = new Map(environmentKeys.map((key) => [key, process.env[key]]));
    const restoreCredential = installControlApiCredential({ token: "console-control-secret", viewers: "", operators: "console-operator" });
    try {
        const runnerSecretFile = path.join(root, "openlit-secrets.env");
        writeFileSync(runnerSecretFile, "AUTODEV_PLAYTEST_CONTROL_API_TOKEN=scoped-playtest-secret\n", { mode: 0o600 });
        process.env.AUTODEV_OPENLIT_SECRET_FILE = runnerSecretFile;
        delete process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
        delete process.env.AUTODEV_PLAYTEST_CONTROL_API_ACTOR;
        process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE = "root";
        process.env.AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN = "analyst-scoped-secret";
        const session = {
            workspaceId: WORKSPACE,
            role: "root",
            actor: "agent-1",
            taskId: "task-1",
            runId: "run-1"
        };
        const delegatedCalls: unknown[] = [];
        const delegatedRunControl = runControlFixture(delegatedCalls);
        const { capabilityRevision } = await delegatedRunControl.getCapabilities(session, WORKSPACE);
        const scopedRequest = runRequest("/control/operations/playtesting/run", {
            launchRequest: visualLaunchRequest({ capabilityRevision })
        });
        scopedRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer scoped-playtest-secret",
            "content-type": "application/json",
            "x-autodev-playtest-session": Buffer.from(JSON.stringify(session)).toString("base64url")
        };
        const runResponse = responseRecorder();
        await didHandleControlApiRequest(scopedRequest, runResponse as unknown as ServerResponse, "/control/operations/playtesting/run", {
            repositoryRoot: path.join(root, "repo"),
            playtestingRunControl: delegatedRunControl
        });
        assert.equal(runResponse.statusCode, 200);
        assert.equal(delegatedCalls.filter((entry) => (entry as { operation?: string }).operation === "start").length, 1);

        const analystSession = {
            workspaceId: WORKSPACE,
            role: PLAYTESTS_ANALYST_ROLE,
            actor: "analyst-1",
            taskId: "analysis-task-1",
            runId: "analysis-run-1"
        };
        const analystRequest = runRequest("/control/operations/playtesting/dispatchAnalystReview", {
            workspaceId: WORKSPACE,
            episodeIds: ["episode-1"]
        });
        analystRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer analyst-scoped-secret",
            "content-type": "application/json",
            "x-autodev-playtest-session": Buffer.from(JSON.stringify(analystSession)).toString("base64url")
        };
        const analystResponse = responseRecorder();
        await didHandleControlApiRequest(
            analystRequest,
            analystResponse as unknown as ServerResponse,
            "/control/operations/playtesting/dispatchAnalystReview",
            {
                repositoryRoot: path.join(root, "repo"),
                playtestingRunControl: runControlFixture(delegatedCalls)
            }
        );
        assert.equal(analystResponse.statusCode, 401);
        assert.equal(delegatedCalls.filter((entry) => (entry as { operation?: string }).operation === "start").length, 1);

        const consoleDispatchRequest = runRequest("/control/operations/playtesting/dispatchAnalystReview", {
            workspaceId: WORKSPACE,
            episodeIds: ["episode-1"]
        });
        consoleDispatchRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer console-control-secret",
            "x-autodev-actor": "console-operator",
            "content-type": "application/json"
        };
        const consoleDispatchResponse = responseRecorder();
        await didHandleControlApiRequest(
            consoleDispatchRequest,
            consoleDispatchResponse as unknown as ServerResponse,
            "/control/operations/playtesting/dispatchAnalystReview",
            {
                repositoryRoot: path.join(root, "repo"),
                playtestingRunControl: runControlFixture(delegatedCalls)
            }
        );
        assert.equal(consoleDispatchResponse.statusCode, 200);
        assert.deepEqual(
            delegatedCalls.find((entry) => (entry as { operation?: string }).operation === "analyst-dispatch"),
            {
                operation: "analyst-dispatch",
                session: {
                    workspaceId: WORKSPACE,
                    role: "operator",
                    actor: `control-api:${createHash("sha256").update("console-operator").digest("hex")}`,
                    operatorAuthenticated: true
                },
                workspaceId: WORKSPACE,
                episodeIds: ["episode-1"]
            }
        );

        const analystCannotUseRunnerCredential = runRequest("/control/operations/playtesting/run", {
            launchRequest: visualLaunchRequest()
        });
        analystCannotUseRunnerCredential.headers = {
            host: "127.0.0.1",
            authorization: "Bearer analyst-scoped-secret",
            "content-type": "application/json",
            "x-autodev-playtest-session": Buffer.from(JSON.stringify(analystSession)).toString("base64url")
        };
        const analystRunDenied = responseRecorder();
        await didHandleControlApiRequest(
            analystCannotUseRunnerCredential,
            analystRunDenied as unknown as ServerResponse,
            "/control/operations/playtesting/run",
            {
                repositoryRoot: path.join(root, "repo"),
                playtestingRunControl: runControlFixture(delegatedCalls)
            }
        );
        assert.equal(analystRunDenied.statusCode, 401);
        assert.deepEqual(
            delegatedCalls.map((entry) => (entry as { operation?: string }).operation),
            ["capabilities", "start", "analyst-dispatch"]
        );

        const missingSessionResponse = responseRecorder();
        const missingSessionRequest = runRequest("/control/playtesting/runs", visualLaunchRequest());
        missingSessionRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer scoped-playtest-secret",
            "content-type": "application/json"
        };
        await didHandleControlApiRequest(missingSessionRequest, missingSessionResponse as unknown as ServerResponse, "/control/playtesting/runs", {
            repositoryRoot: path.join(root, "repo"),
            playtestingRunControl: runControlFixture(delegatedCalls)
        });
        assert.equal(missingSessionResponse.statusCode, 401);
        assert.deepEqual(
            delegatedCalls.map((entry) => (entry as { operation?: string }).operation),
            ["capabilities", "start", "analyst-dispatch"]
        );

        const escalatedSessionRequest = runRequest("/control/operations/playtesting/run", {
            launchRequest: visualLaunchRequest()
        });
        escalatedSessionRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer scoped-playtest-secret",
            "content-type": "application/json",
            "x-autodev-playtest-session": Buffer.from(JSON.stringify({ ...session, role: "operator" })).toString("base64url")
        };
        const escalated = responseRecorder();
        await didHandleControlApiRequest(escalatedSessionRequest, escalated as unknown as ServerResponse, "/control/operations/playtesting/run", {
            repositoryRoot: path.join(root, "repo"),
            playtestingRunControl: runControlFixture(delegatedCalls)
        });
        assert.equal(escalated.statusCode, 403);
        assert.deepEqual(
            delegatedCalls.map((entry) => (entry as { operation?: string }).operation),
            ["capabilities", "start", "analyst-dispatch"]
        );

        const forbiddenSurface = responseRecorder();
        await didHandleControlApiRequest(
            Object.assign(Readable.from([]), {
                method: "GET",
                url: `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`,
                headers: {
                    host: "127.0.0.1",
                    authorization: "Bearer scoped-playtest-secret",
                    "x-autodev-actor": "agent-1"
                }
            }) as unknown as IncomingMessage,
            forbiddenSurface as unknown as ServerResponse,
            `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`
        );
        assert.equal(forbiddenSurface.statusCode, 401);
        assert.equal(
            (
                JSON.parse(forbiddenSurface.body ?? "{}") as {
                    error?: { code?: string };
                }
            ).error?.code,
            "autodev_control_api_unauthorized"
        );
    } finally {
        restoreCredential();
        for (const key of environmentKeys) {
            const value = previous.get(key);
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true });
    }
});

test("media API serves an episode's linked launch logs as inert plain text", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-playtesting-launch-log-"));
    try {
        const store = new PlaytestArtifactStore({ workspaceId: WORKSPACE, rootDirectory: root });
        const log = store.writeArtifact({
            artifactId: "launch-log-episode-log-attempt-1-serve",
            mediaType: PLAYTEST_LAUNCH_LOG_MEDIA_TYPE,
            bytes: new TextEncoder().encode("<script>alert(1)</script> listening on 127.0.0.1:5173\n")
        });
        const mislabeled = store.writeArtifact({
            artifactId: "launch-log-episode-log-attempt-1-build",
            mediaType: "text/html",
            bytes: new Uint8Array([60])
        });
        const episode = {
            episodeId: "episode-log",
            frames: [],
            launchLogs: [
                { logId: "attempt-1-serve", artifact: log.reference },
                { logId: "attempt-1-build", artifact: mislabeled.reference }
            ]
        };
        const options = {
            readWorkspaceCatalog: catalog,
            repository: readRepository({ getEpisode: async () => episode as never }),
            artifactStoreForWorkspace: () => store
        };
        const read = async (artifactId: string) => {
            const response = responseRecorder();
            const pathname = `/control/playtesting/episodes/episode-log/media/${artifactId}`;
            await didHandlePlaytestingControlApiRequest(
                request(`${pathname}?workspaceId=${encodeURIComponent(WORKSPACE)}`),
                response as unknown as ServerResponse,
                pathname,
                { actor: "console-viewer", role: "viewer" },
                options
            );
            return response;
        };
        const served = await read(log.reference.artifactId);
        assert.equal(served.statusCode, 200);
        assert.equal(served.headers["content-type"], "text/plain; charset=utf-8");
        assert.equal(served.headers["x-content-type-options"], "nosniff");
        assert.equal(served.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal((await read(mislabeled.reference.artifactId)).statusCode, 503, "a log not stored as plain text is never served");
        assert.equal((await read("launch-log-episode-other-attempt-1-serve")).statusCode, 404);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("frame API serves only linked, bounded, signature-checked raster images", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-playtesting-frame-"));
    try {
        const store = new PlaytestArtifactStore({
            workspaceId: WORKSPACE,
            rootDirectory: root
        });
        const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
        const written = store.writeArtifact({
            mediaType: "image/png",
            bytes: imageBytes
        });
        const episode = {
            episodeId: "episode-frame",
            frames: [{ kind: "frame", id: written.reference.artifactId, frameIndex: 0 }],
            launchLogs: []
        };
        const repository = readRepository({
            getEpisode: async () => episode as never
        });
        const response = responseRecorder();
        await didHandlePlaytestingControlApiRequest(
            request(`/control/playtesting/episodes/episode-frame/media/${written.reference.artifactId}?workspaceId=${encodeURIComponent(WORKSPACE)}`),
            response as unknown as ServerResponse,
            `/control/playtesting/episodes/episode-frame/media/${written.reference.artifactId}`,
            { actor: "console-viewer", role: "viewer" },
            {
                readWorkspaceCatalog: catalog,
                repository,
                artifactStoreForWorkspace: () => store
            }
        );
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["content-type"], "image/png");
        assert.equal(response.headers["x-content-type-options"], "nosniff");
        assert.equal(response.headers["content-length"], imageBytes.byteLength);

        const unlinked = responseRecorder();
        await didHandlePlaytestingControlApiRequest(
            request(`/control/playtesting/episodes/episode-frame/media/unlinked-frame?workspaceId=${encodeURIComponent(WORKSPACE)}`),
            unlinked as unknown as ServerResponse,
            "/control/playtesting/episodes/episode-frame/media/unlinked-frame",
            { actor: "console-viewer", role: "viewer" },
            {
                readWorkspaceCatalog: catalog,
                repository,
                artifactStoreForWorkspace: () => store
            }
        );
        assert.equal(unlinked.statusCode, 404);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
