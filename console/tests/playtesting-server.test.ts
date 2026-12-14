import assert from "node:assert/strict";
import test from "node:test";

import {
    PLAYTEST_LAUNCH_REQUEST_SCHEMA,
    PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_MAX_BATCH_ASSIGNMENTS
} from "@simulatorlife/autodev-core";

import {
    fetchPlaytestingEpisode,
    fetchPlaytestingEpisodesPage,
    fetchPlaytestingFinding,
    fetchPlaytestingFrame,
    fetchPlaytestingHumanValidation,
    fetchPlaytestingPage,
    fetchPlaytestingReadiness,
    fetchPlaytestingReviews,
    fetchPlaytestingWindow,
    playtestingReadinessFailure
} from "../app/playtesting/playtesting-server.ts";
import { fetchControlApiBinary, startPlaytestingRun } from "../src/lib/server/control-api.ts";

const config = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "secret-control-token"
};
const workspaceId = "owner/game";

test("run client forwards typed input through the generated operation and leaves validation to Runtime", async () => {
    let requestedUrl = "";
    let requestedMethod = "";
    const bodies: unknown[] = [];
    let calls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
        const upstream = input instanceof Request ? input.clone() : new Request(input, init);
        calls += 1;
        requestedUrl = upstream.url;
        requestedMethod = upstream.method;
        const body = await upstream.json();
        bodies.push(body);
        const launch = (
            body as {
                readonly launchRequest: { readonly capabilityRevision: string; readonly operation: { readonly assignments: readonly unknown[] } };
            }
        ).launchRequest;
        if (launch.operation.assignments.length > PLAYTESTS_MAX_BATCH_ASSIGNMENTS || launch.capabilityRevision === "stale") {
            return Response.json(
                { error: { code: "autodev_control_api_validation_error", message: "The launch request is invalid." } },
                { status: 400 }
            );
        }
        return response({
            ok: true,
            data: {
                batchId: "batch-1000",
                assignmentCount: PLAYTESTS_MAX_BATCH_ASSIGNMENTS,
                assignmentIds: Array.from({ length: PLAYTESTS_MAX_BATCH_ASSIGNMENTS }, (_, index) => `a-${String(index + 1).padStart(4, "0")}`),
                sessions: Array.from({ length: PLAYTESTS_MAX_BATCH_ASSIGNMENTS }, (_, index) => {
                    const assignmentId = `a-${String(index + 1).padStart(4, "0")}`;
                    return { assignmentId, episodeId: `batch-1000.${assignmentId}` };
                }),
                createdAt: "2026-10-16T12:00:00.000Z",
                status: "running"
            },
            meta: { command: "playtesting.run", duration: "0ms" }
        });
    };
    const assignments = Array.from({ length: PLAYTESTS_MAX_BATCH_ASSIGNMENTS }, (_, index) => ({
        scenario: "tutorial",
        policy: "random",
        seed: "seed-" + String(index + 1),
        maxSteps: 20
    }));
    const launch = (batch: typeof assignments, capabilityRevision = "f".repeat(64)) => ({
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        mode: "adapter-accelerated" as const,
        workspaceId,
        requestId: "console-server-request-1",
        capabilityRevision,
        operation: { kind: "batch" as const, assignments: batch }
    });
    const started = await startPlaytestingRun({ launchRequest: launch(assignments) } as Parameters<typeof startPlaytestingRun>[0], config, {
        fetchImpl
    });
    assert.equal(started.kind, "ok");
    assert.equal(new URL(requestedUrl).pathname, "/control/operations/playtesting/run");
    assert.equal(requestedMethod, "POST");
    assert.deepEqual(bodies[0], { launchRequest: launch(assignments) });
    if (started.kind === "ok") assert.equal(started.data.batchId, "batch-1000");

    const oversized = await startPlaytestingRun(
        { launchRequest: launch([...assignments, { ...assignments[0]!, seed: "extra" }]) } as Parameters<typeof startPlaytestingRun>[0],
        config,
        { fetchImpl }
    );
    assert.equal(oversized.kind, "http-error");

    const invalidRevision = await startPlaytestingRun(
        { launchRequest: launch(assignments.slice(0, 1), "stale") } as Parameters<typeof startPlaytestingRun>[0],
        config,
        { fetchImpl }
    );
    assert.equal(invalidRevision.kind, "http-error");
    assert.equal(calls, 3);
});

function response(payload: unknown): Response {
    return Response.json(payload, { status: 200 });
}

function adapterEpisodeRecord() {
    return {
        schema: PLAYTESTS_EPISODE_SCHEMA,
        episodeId: "episode-1",
        revision: 1,
        batchId: "batch-1",
        assignmentId: null,
        branchLineage: null,
        executionProvenance: {
            mode: "adapter-accelerated",
            source: {
                kind: "repo-checkout",
                repository: workspaceId,
                revision: "a".repeat(40),
                revisionConfidence: "verified",
                checkoutState: "clean",
                artifactFingerprint: null,
                targetId: null,
                targetOrigin: null,
                runtimeTarget: "adapter-1"
            },
            observationSource: "engine-adapter",
            actionSource: "engine-policy",
            derivedFrom: null,
            provenanceRevision: 2
        },
        playerDebrief: {
            schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
            status: "not-applicable",
            reason: "non-reflective-policy"
        },
        identity: {
            workspaceId,
            repository: workspaceId,
            buildSha: "a".repeat(40),
            gameBuild: "build-1",
            scenarioId: "tutorial",
            configHash: "b".repeat(64),
            seed: "seed-1",
            rngInitialStateHash: null,
            rngAlgorithm: null,
            rngVersion: null,
            policyId: "test-policy",
            policyVersion: "1",
            modelId: null,
            modelRevision: null,
            observationSchemaHash: "c".repeat(64),
            actionSchemaHash: "d".repeat(64),
            eventSchemaHash: "e".repeat(64),
            protocolVersion: 1,
            runtimeVersion: "runtime-1",
            environmentHash: "f".repeat(64),
            runtimePlatform: "fixture"
        },
        scenarioFamily: "tutorial",
        policyCohort: "novice",
        strategy: "test",
        status: "completed",
        termination: { reason: "unknown", step: null },
        outcome: "unknown",
        outcomeMetrics: {},
        completionCounts: {
            assigned: 1,
            started: 1,
            completed: 1,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 0,
            reviewed: 0,
            eligible: 0
        },
        replayStatus: "unavailable",
        trace: null,
        frames: [],
        stepCount: 0,
        metrics: [],
        findingIds: [],
        assignedAt: "2026-10-17T12:00:00.000Z",
        startedAt: "2026-10-17T12:00:01.000Z",
        completedAt: "2026-10-17T12:00:02.000Z",
        simulationWallMs: null,
        logicalTicks: null,
        policyInferenceMs: null,
        nativeDurationMs: null,
        completeness: "unknown",
        missingReasons: ["unobserved"]
    };
}

test("Playtesting readiness validates workspace and reports schema startup without waiting for Data", async () => {
    let requested = "";
    const result = await fetchPlaytestingReadiness(workspaceId, config, {
        fetchImpl: (async (input, init) => {
            const upstreamRequest = input instanceof Request ? input : new Request(input, init);
            requested = upstreamRequest.url;
            return response({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-readiness-v1",
                    workspaceId,
                    status: "initializing"
                },
                meta: { command: "playtesting.readDataReadiness", duration: "1ms" }
            });
        }) as typeof fetch
    });
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") assert.equal(result.data.status, "initializing");
    const readinessUrl = new URL(requested);
    assert.equal(readinessUrl.pathname, "/control/operations/playtesting/readDataReadiness");
    assert.equal(readinessUrl.searchParams.get("workspaceId"), workspaceId);

    const rejected = await fetchPlaytestingReadiness("not-canonical", config, {
        fetchImpl: (async () => {
            throw new Error("invalid workspace must be rejected locally");
        }) as typeof fetch
    });
    assert.equal(rejected.kind, "invalid-response");
});

test("Playtesting readiness retry uses the operator-only initialization route", async () => {
    let method = "";
    let requested = "";
    const result = await fetchPlaytestingReadiness(workspaceId, config, {
        retry: true,
        fetchImpl: (async (input, init) => {
            const upstreamRequest = input instanceof Request ? input : new Request(input, init);
            requested = upstreamRequest.url;
            method = upstreamRequest.method;
            return response({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-readiness-v1",
                    workspaceId,
                    status: "initializing"
                },
                meta: { command: "playtesting.initializeData", duration: "1ms" }
            });
        }) as typeof fetch
    });
    assert.equal(result.kind, "ok");
    assert.equal(method, "POST");
    assert.equal(new URL(requested).pathname, "/control/operations/playtesting/initializeData");
});

test("Playtesting readiness rejects cross-workspace or malformed status responses", async () => {
    const result = await fetchPlaytestingReadiness(workspaceId, config, {
        fetchImpl: (async () =>
            response({
                schema: "autodev-control-playtesting-readiness-v1",
                workspaceId: "other/game",
                status: "ready"
            })) as typeof fetch
    });
    assert.equal(result.kind, "invalid-response");
});

test("resource initialization errors share the readiness UX mapping", () => {
    assert.deepEqual(
        playtestingReadinessFailure({
            kind: "http-error",
            status: 503,
            code: "autodev_control_playtesting_source_initializing",
            message: "Schema DDL is still running."
        }),
        {
            status: "initializing",
            code: "autodev_control_playtesting_source_initializing",
            message: "Schema DDL is still running."
        }
    );
    assert.equal(
        playtestingReadinessFailure({
            kind: "http-error",
            status: 503,
            code: "autodev_control_playtesting_source_unavailable",
            message: "Schema initialization failed."
        })?.status,
        "unavailable"
    );
    assert.equal(
        playtestingReadinessFailure({
            kind: "http-error",
            status: 404,
            code: "autodev_control_playtesting_episode_not_found",
            message: "Episode not found."
        }),
        null
    );
});

test("resource read transient errors map to the shared readiness state", () => {
    assert.deepEqual(
        playtestingReadinessFailure({
            kind: "http-error",
            status: 503,
            code: "autodev_control_playtesting_source_initializing",
            message: "The schema is still initializing."
        }),
        {
            status: "initializing",
            code: "autodev_control_playtesting_source_initializing",
            message: "The schema is still initializing."
        }
    );
    assert.equal(
        playtestingReadinessFailure({
            kind: "http-error",
            status: 503,
            code: "autodev_control_playtesting_source_unavailable",
            message: "Schema initialization failed."
        })?.status,
        "unavailable"
    );
    assert.equal(
        playtestingReadinessFailure({
            kind: "http-error",
            status: 404,
            code: "autodev_control_playtesting_episode_not_found",
            message: "The episode was not found."
        }),
        null
    );
});

test("Playtesting episode page fetch uses the generated operation path and validates keyset totals", async () => {
    let requested = "";
    let authorization = "";
    let actor = "";
    const result = await fetchPlaytestingEpisodesPage(
        {
            workspaceId,
            limit: 25,
            cursor: "next-keyset",
            filters: { buildSha: "a".repeat(40), cohort: "novice" }
        },
        config,
        {
            fetchImpl: (async (input, init) => {
                requested = input instanceof Request ? input.url : String(input);
                const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
                authorization = headers.get("authorization") ?? "";
                actor = headers.get("x-autodev-actor") ?? "";
                return response({
                    ok: true,
                    data: {
                        schema: "autodev-control-playtesting-page-v1",
                        workspaceId,
                        resource: "episodes",
                        readOnly: true,
                        page: { rows: [], total: 10_000, nextCursor: "next-keyset-2" }
                    },
                    meta: { command: "playtesting.listEpisodes", duration: "1ms" }
                });
            }) as typeof fetch
        }
    );
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.data.page.total, 10_000);
    assert.equal(result.data.page.nextCursor, "next-keyset-2");
    const url = new URL(requested);
    assert.equal(url.pathname, "/control/operations/playtesting/listEpisodes");
    assert.equal(url.searchParams.get("workspaceId"), workspaceId);
    assert.equal(url.searchParams.get("buildSha"), "a".repeat(40));
    assert.equal(url.searchParams.get("cohort"), "novice");
    assert.equal(url.searchParams.get("cursor"), "next-keyset");
    assert.equal(authorization, `Bearer ${config.serviceToken}`);
    assert.equal(actor, "autodev-local");
});

test("Playtesting episode page rejects enum filters outside the generated operation contract", async () => {
    let calls = 0;
    const result = await fetchPlaytestingEpisodesPage({ workspaceId, limit: 50, filters: { status: "not-an-episode-state" } }, config, {
        fetchImpl: (async () => {
            calls += 1;
            return response({});
        }) as typeof fetch
    });

    assert.equal(result.kind, "http-error");
    if (result.kind !== "http-error") return;
    assert.equal(result.status, 400);
    assert.equal(result.code, "autodev_control_api_validation_error");
    assert.equal(calls, 0);
});

test("a finding is read by id through the generated findings operation", async () => {
    const findingId = `finding-${"a".repeat(64)}`;
    let requested = "";
    let requestedMethod = "";
    let requestedBody: Record<string, unknown> | null = null;
    const result = await fetchPlaytestingFinding(workspaceId, findingId, config, {
        fetchImpl: (async (input) => {
            if (input instanceof Request) {
                requested = input.url;
                requestedMethod = input.method;
                requestedBody = (await input.clone().json()) as Record<string, unknown>;
            } else {
                requested = String(input);
            }
            return response({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-page-v1",
                    workspaceId,
                    resource: "findings",
                    readOnly: true,
                    page: { rows: [], total: 0, nextCursor: null }
                },
                meta: { command: "playtest.findings", duration: "0ms" }
            });
        }) as typeof fetch
    });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    // The generated POST contract carries the finding lookup in its JSON body.
    const url = new URL(requested);
    assert.equal(url.pathname, "/control/operations/playtesting/findings");
    assert.equal(requestedMethod, "POST");
    assert.deepEqual(requestedBody, { workspaceId, limit: 1, findingId });
    // A finding that does not exist reads as no such finding, not as an error.
    assert.equal(result.data, null);
});

test("Playtesting pages use generated Incur paths and preserve their typed filters", async () => {
    const findingId = `finding-${"b".repeat(64)}`;
    const requests: URL[] = [];
    const methods: string[] = [];
    const bodies: (Record<string, unknown> | null)[] = [];
    const pages = [
        { resource: "batches", operation: "listBatches", filters: { buildSha: "a".repeat(40), status: "completed" } },
        { resource: "findings", operation: "findings", filters: { severity: "major", evidenceStatus: "verified" }, findingId },
        {
            resource: "comparisons",
            operation: "listComparisons",
            filters: { benchmarkId: "benchmark-1", experimentId: "experiment-1", decision: "hold-not-comparable" }
        },
        { resource: "benchmarks", operation: "listBenchmarks", filters: { referenceBuildSha: "c".repeat(40), measurementVersion: "v1" } },
        { resource: "experiments", operation: "listExperiments", filters: { benchmarkId: "benchmark-1", state: "completed" } },
        {
            resource: "human-studies",
            operation: "listHumanStudies",
            filters: { benchmarkId: "benchmark-1", instrument: "miniPXI", approved: "true" }
        }
    ] as const;

    for (const page of pages) {
        const result = await fetchPlaytestingPage(
            page.resource,
            {
                workspaceId,
                limit: 25,
                filters: page.filters,
                ...(page.resource === "findings" && { findingId })
            },
            config,
            {
                fetchImpl: (async (input, init) => {
                    const inputRequest = input instanceof Request ? input : null;
                    const url = new URL(inputRequest?.url ?? String(input));
                    const method = inputRequest?.method ?? init?.method ?? "GET";
                    methods.push(method);
                    requests.push(url);
                    const body =
                        method === "GET"
                            ? null
                            : inputRequest === null
                              ? init?.body === undefined
                                  ? null
                                  : JSON.parse(String(init.body))
                              : await inputRequest.clone().json();
                    bodies.push(body as Record<string, unknown> | null);
                    return response({
                        ok: true,
                        data: {
                            schema: "autodev-control-playtesting-page-v1",
                            workspaceId,
                            resource: page.resource,
                            readOnly: true,
                            page: { rows: [], total: 0, nextCursor: null }
                        },
                        meta: { command: "playtest." + page.operation, duration: "0ms" }
                    });
                }) as typeof fetch
            }
        );
        assert.equal(result.kind, "ok", page.resource + " accepts a valid canonical page response");
    }

    assert.deepEqual(
        requests.map((url) => url.pathname),
        pages.map((page) => "/control/operations/playtesting/" + page.operation)
    );
    assert.deepEqual(methods, ["GET", "POST", "GET", "GET", "GET", "GET"]);
    for (const [index, url] of requests.entries()) {
        if (index === 1) continue;
        assert.equal(url.searchParams.get("workspaceId"), workspaceId);
        assert.equal(url.searchParams.get("limit"), "25");
    }
    assert.equal(requests[0]?.searchParams.get("status"), "completed");
    assert.deepEqual(bodies[1], {
        workspaceId,
        limit: 25,
        severity: "major",
        evidenceStatus: "verified",
        findingId
    });
    assert.equal(requests[2]?.searchParams.get("decision"), "hold-not-comparable");
    assert.equal(requests[3]?.searchParams.get("referenceBuildSha"), "c".repeat(40));
    assert.equal(requests[4]?.searchParams.get("state"), "completed");
    assert.equal(requests[5]?.searchParams.get("benchmarkId"), "benchmark-1");
    assert.equal(requests[5]?.searchParams.get("instrument"), "miniPXI");
    assert.equal(requests[5]?.searchParams.get("approved"), "true");
});

test("Playtesting persisted reviews use the generated Incur operation and Core response schema", async () => {
    let requested = "";
    let authorization = "";
    let actor = "";
    const result = await fetchPlaytestingReviews(
        workspaceId,
        config,
        {
            fetchImpl: (async (input) => {
                const request = input instanceof Request ? input : new Request(input);
                requested = request.url;
                authorization = request.headers.get("authorization") ?? "";
                actor = request.headers.get("x-autodev-actor") ?? "";
                return response({
                    ok: true,
                    data: {
                        schema: "autodev-control-playtesting-reviews-v2",
                        workspaceId,
                        total: 1,
                        rows: [
                            {
                                reviewId: "review-1",
                                episodeId: "episode-1",
                                workspaceId,
                                kind: "discovery",
                                status: "complete",
                                createdAt: "2026-10-17T12:00:00.000Z",
                                observationCount: 0,
                                interpretationCount: 0,
                                findingCount: 0,
                                headline: "Review headline",
                                summary: "Review summary.",
                                hypotheses: [],
                                findings: [],
                                evidenceRefs: []
                            }
                        ],
                        nextCursor: null
                    },
                    meta: { command: "playtesting.listReviews", duration: "0ms" }
                });
            }) as typeof fetch
        },
        17
    );

    assert.equal(result.kind, "ok");
    if (result.kind === "ok") {
        assert.equal(result.data.total, 1);
        assert.equal(result.data.rows[0]?.kind, "discovery");
    }
    const url = new URL(requested);
    assert.equal(url.pathname, "/control/operations/playtesting/listReviews");
    assert.equal(url.searchParams.get("workspaceId"), workspaceId);
    assert.equal(url.searchParams.get("limit"), "17");
    assert.equal(authorization, `Bearer ${config.serviceToken}`);
    assert.equal(actor, "autodev-local");
});

test("Playtesting page rejects a response for another workspace rather than rendering its rows", async () => {
    const result = await fetchPlaytestingPage("findings", { workspaceId, limit: 50 }, config, {
        fetchImpl: (async () =>
            response({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-page-v1",
                    workspaceId: "other/game",
                    resource: "findings",
                    readOnly: true,
                    page: { rows: [], total: 0, nextCursor: null }
                },
                meta: { command: "playtest.findings", duration: "0ms" }
            })) as typeof fetch
    });
    assert.equal(result.kind, "invalid-response");
});

test("Playtesting episode detail uses the generated operation and preserves the Core response", async () => {
    let requested = "";
    let authorization = "";
    let actor = "";
    const episode = adapterEpisodeRecord();
    const discoveryReview = {
        schema: PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
        analysisKind: "discovery",
        reviewId: "discovery-review-1",
        version: 1,
        workspaceId,
        batchId: "batch-1",
        episodeId: "episode-1",
        supersedes: null,
        evidencePacket: {
            packetId: "packet-discovery-1",
            artifact: {
                artifactId: "packet-discovery-1",
                sha256: "b".repeat(64),
                bytes: 512,
                mediaType: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE
            }
        },
        authorRole: "playtest-analyst",
        authorId: "analyst-1",
        measurementVersion: "playtesting-measurement-v2",
        chronologicalSummary: "A visible control was observed.",
        observations: [
            {
                hypothesisId: "obs-1",
                status: "hypothesis",
                text: "A visible control was available.",
                evidenceRefs: [{ kind: "episode", id: "episode-1" }]
            }
        ],
        interpretations: [],
        alternativeExplanations: [],
        experiments: [],
        evidenceRefs: [{ kind: "episode", id: "episode-1" }],
        createdAt: "2026-10-17T12:00:00.000Z",
        status: "hypothesis"
    };
    const detail = {
        schema: "autodev-control-playtesting-detail-v4",
        workspaceId,
        resource: "episode",
        readOnly: true,
        record: episode,
        latestReview: null,
        latestDiscoveryReview: discoveryReview,
        visualAssignment: null
    };
    const result = await fetchPlaytestingEpisode(workspaceId, "episode-1", config, {
        fetchImpl: (async (input) => {
            const request = input instanceof Request ? input : new Request(input);
            requested = request.url;
            authorization = request.headers.get("authorization") ?? "";
            actor = request.headers.get("x-autodev-actor") ?? "";
            return response({ ok: true, data: detail });
        }) as typeof fetch
    });
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") {
        assert.deepEqual(result.data, detail);
        assert.deepEqual(result.data.record, episode);
        assert.equal(result.data.latestReview, null);
        assert.deepEqual(result.data.latestDiscoveryReview, discoveryReview);
        assert.equal(result.data.visualAssignment, null);
    }
    const url = new URL(requested);
    assert.equal(url.pathname, "/control/operations/playtesting/readEpisode");
    assert.equal(url.searchParams.get("workspaceId"), workspaceId);
    assert.equal(url.searchParams.get("episodeId"), "episode-1");
    assert.equal(authorization, `Bearer ${config.serviceToken}`);
    assert.equal(actor, "autodev-local");
});

test("Playtesting episode detail validates workspace and rejects incompatible Core detail", async () => {
    let calls = 0;
    const invalidWorkspace = await fetchPlaytestingEpisode("bad-workspace", "episode-1", config, {
        fetchImpl: (async () => {
            calls += 1;
            return response({});
        }) as typeof fetch
    });
    assert.equal(invalidWorkspace.kind, "invalid-response");
    assert.equal(calls, 0);

    const stale = await fetchPlaytestingEpisode(workspaceId, "episode-1", config, {
        fetchImpl: (async () =>
            response({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-detail-v2",
                    workspaceId,
                    resource: "episode",
                    readOnly: true,
                    record: adapterEpisodeRecord(),
                    latestReview: null,
                    latestDiscoveryReview: null
                }
            })) as typeof fetch
    });
    assert.equal(stale.kind, "invalid-response");
    if (stale.kind === "invalid-response") {
        assert.match(stale.message, /detail-v4/u);
    }

    const adapterWithVisualAssignment = await fetchPlaytestingEpisode(workspaceId, "episode-1", config, {
        fetchImpl: (async () =>
            response({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-detail-v4",
                    workspaceId,
                    resource: "episode",
                    readOnly: true,
                    record: adapterEpisodeRecord(),
                    latestReview: null,
                    latestDiscoveryReview: null,
                    visualAssignment: {
                        targetId: "racing-game-local",
                        targetApprovalId: "approval-1",
                        targetRevision: 1,
                        targetOrigin: "http://127.0.0.1:5173",
                        areasOfFocus: null
                    }
                }
            })) as typeof fetch
    });
    assert.equal(adapterWithVisualAssignment.kind, "invalid-response");
});

test("Playtesting episode detail preserves generated operation failures", async () => {
    const unavailable = await fetchPlaytestingEpisode(workspaceId, "episode-1", config, {
        fetchImpl: (async () =>
            Response.json(
                { error: { code: "autodev_control_playtesting_visual_assignment_unavailable", message: "Assignment unavailable." } },
                { status: 503 }
            )) as typeof fetch
    });
    assert.equal(unavailable.kind, "http-error");
    if (unavailable.kind !== "http-error") {
        return;
    }

    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.code, "autodev_control_playtesting_visual_assignment_unavailable");
});

test("Playtesting window fetch uses the generated operation path and query contract", async () => {
    const requestArguments = {
        workspaceId,
        episodeId: "episode-1",
        artifactId: "trace-window-1",
        fromStep: 10,
        toStep: 12
    } as const;
    let requestedUrl = "";
    let requestedMethod = "";
    const bytesBase64 = Buffer.from('{"step":10,"eventId":"event-10"}\n').toString("base64");
    const result = await fetchPlaytestingWindow(requestArguments, config, {
        fetchImpl: (async (input, init) => {
            const request = input instanceof Request ? input.clone() : new Request(input, init);
            requestedUrl = request.url;
            requestedMethod = request.method;
            return response({
                ok: true,
                data: {
                    artifactId: requestArguments.artifactId,
                    sourceSha256: "b".repeat(64),
                    contentSha256: "c".repeat(64),
                    bytes: Buffer.from(bytesBase64, "base64").byteLength,
                    fromStep: requestArguments.fromStep,
                    toStep: requestArguments.toStep,
                    lineCount: 1,
                    bytesBase64
                },
                meta: { command: "playtest.readWindow", duration: "0ms" }
            });
        }) as typeof fetch
    });
    const url = new URL(requestedUrl);
    assert.equal(requestedMethod, "GET");
    assert.equal(url.pathname, "/control/operations/playtesting/readWindow");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        workspaceId,
        episodeId: requestArguments.episodeId,
        artifactId: requestArguments.artifactId,
        fromStep: String(requestArguments.fromStep),
        toStep: String(requestArguments.toStep)
    });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") {
        return;
    }

    assert.equal(result.data.artifactId, requestArguments.artifactId);
    assert.equal(result.data.bytesBase64, bytesBase64);
});

test("human validation read accepts only scoped suppression-aware aggregates", async () => {
    const studyId = "human-study-1";
    const buildSha = "b".repeat(40);
    let requested = "";
    let requestedMethod = "";
    let requestedBody: unknown;
    const result = await fetchPlaytestingHumanValidation(workspaceId, studyId, buildSha, config, {
        fetchImpl: (async (input, init) => {
            const request = input instanceof Request ? input.clone() : new Request(input, init);
            requested = request.url;
            requestedMethod = request.method;
            requestedBody = await request.json();
            return response({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-human-validation-v1",
                    workspaceId,
                    studyId,
                    buildSha,
                    preference: null,
                    summary: {
                        revision: 2,
                        benchmarkId: "benchmark-1",
                        instrument: "miniPXI",
                        measurementVersion: "playtesting-measurement-v2",
                        suppressionState: "suppressed",
                        retainedParticipants: null,
                        items: [
                            {
                                itemId: "ENJ",
                                suppressionState: "suppressed",
                                mean: null,
                                respondentCount: null,
                                missingCount: null,
                                categoryCounts: null,
                                unit: "native-Likert-minus3-plus3"
                            }
                        ],
                        constructs: [],
                        pairedDifferences: []
                    }
                },
                meta: { command: "playtest.humanValidationSummary", duration: "0ms" }
            });
        }) as typeof fetch
    });
    assert.equal(result.kind, "ok");
    assert.equal(new URL(requested).pathname, "/control/operations/playtesting/humanValidationSummary");
    assert.equal(requestedMethod, "POST");
    assert.deepEqual(requestedBody, { workspaceId, studyId, buildSha });

    const leaksIdentity = await fetchPlaytestingHumanValidation(workspaceId, studyId, buildSha, config, {
        fetchImpl: (async () =>
            response({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-human-validation-v1",
                    workspaceId,
                    studyId,
                    buildSha,
                    preference: null,
                    summary: {
                        revision: 1,
                        benchmarkId: null,
                        instrument: "miniPXI",
                        measurementVersion: "measurement-v1",
                        suppressionState: "unsuppressed",
                        retainedParticipants: 5,
                        items: [
                            {
                                itemId: "ENJ",
                                suppressionState: "unsuppressed",
                                mean: 1,
                                respondentCount: 5,
                                missingCount: 0,
                                categoryCounts: { "1": 5 },
                                unit: "native-Likert-minus3-plus3",
                                participantId: "must-not-cross-boundary"
                            }
                        ],
                        constructs: [],
                        pairedDifferences: []
                    }
                },
                meta: { command: "playtest.humanValidationSummary", duration: "0ms" }
            })) as typeof fetch
    });
    assert.equal(leaksIdentity.kind, "invalid-response");
});

test("Playtesting frame fetch accepts only bounded inert raster image bytes", async () => {
    const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    let authorization = "";
    let actor = "";
    const result = await fetchPlaytestingFrame(workspaceId, "episode-1", "frame-1", config, {
        fetchImpl: (async (_input, init) => {
            const headers = new Headers(init?.headers);
            authorization = headers.get("authorization") ?? "";
            actor = headers.get("x-autodev-actor") ?? "";
            return new Response(signature, {
                status: 200,
                headers: { "content-type": "image/png" }
            });
        }) as typeof fetch
    });
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") {
        assert.equal(result.data.mediaType, "image/png");
        assert.deepEqual(result.data.bytes, signature);
    }
    assert.equal(authorization, `Bearer ${config.serviceToken}`);
    assert.equal(actor, "autodev-local");
});

test("Playtesting frame fetch refuses non-local paths and active content types", async () => {
    const invalidPath = await fetchControlApiBinary("https://attacker.example/steal-token", config, {
        fetchImpl: (async () => {
            throw new Error("must not issue a request");
        }) as typeof fetch
    });
    assert.equal(invalidPath.kind, "invalid-response");

    const activeContent = await fetchPlaytestingFrame(workspaceId, "episode-1", "frame-1", config, {
        fetchImpl: (async () =>
            new Response("<svg onload=alert(1)>", {
                status: 200,
                headers: { "content-type": "image/svg+xml" }
            })) as typeof fetch
    });
    assert.equal(activeContent.kind, "invalid-response");
});
