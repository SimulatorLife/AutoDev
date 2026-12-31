import assert from "node:assert/strict";
import test from "node:test";

import { PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE, PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA } from "@simulatorlife/autodev-core";

import { visualLaunchRequest } from "../../runtime/tests/support/playtesting-launch.ts";
import { visualEpisodeRecord } from "../../runtime/tests/support/playtesting-visual-records.ts";
import {
    fetchPlaytestingComparison,
    fetchPlaytestingEpisode,
    fetchPlaytestingEpisodeFindingCounts,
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
        const { capabilityRevision } = (body as { readonly launchRequest: { readonly capabilityRevision: string } }).launchRequest;
        if (capabilityRevision === "stale") {
            return Response.json(
                { error: { code: "autodev_control_api_validation_error", message: "The launch request is invalid." } },
                { status: 400 }
            );
        }
        return response({
            ok: true,
            data: {
                batchId: "batch-1",
                assignmentCount: 1,
                assignmentIds: ["a-0001"],
                sessions: [{ assignmentId: "a-0001", episodeId: "ep-1-a-0001" }],
                createdAt: "2026-10-16T12:00:00.000Z",
                status: "running"
            },
            meta: { command: "playtesting.run", duration: "0ms" }
        });
    };
    const launchRequest = visualLaunchRequest({ workspaceId });
    const started = await startPlaytestingRun({ launchRequest }, config, { fetchImpl });
    assert.equal(started.kind, "ok");
    assert.equal(new URL(requestedUrl).pathname, "/control/operations/playtesting/run");
    assert.equal(requestedMethod, "POST");
    assert.deepEqual(bodies[0], { launchRequest });
    if (started.kind === "ok") assert.equal(started.data.batchId, "batch-1");

    const invalidRevision = await startPlaytestingRun({ launchRequest: { ...launchRequest, capabilityRevision: "stale" } }, config, { fetchImpl });
    assert.equal(invalidRevision.kind, "http-error");
    assert.equal(calls, 2);
});

function response(payload: unknown): Response {
    return Response.json(payload, { status: 200 });
}

const EPISODE_RECORD = visualEpisodeRecord({ workspaceId, batchId: "batch-1", assignmentId: "a-0001", overrides: { episodeId: "episode-1" } });
const EPISODE_LAUNCH = {
    source: EPISODE_RECORD.launchSource,
    grant: EPISODE_RECORD.grant,
    persona: EPISODE_RECORD.persona,
    areasOfFocus: null
};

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
            filters: { buildSha: "a".repeat(40), gameOutcome: "win" }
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
    assert.equal(url.searchParams.get("gameOutcome"), "win");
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
            resource: "human-studies",
            operation: "listHumanStudies",
            filters: { instrument: "miniPXI", approved: "true" }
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
    assert.deepEqual(methods, ["GET", "POST", "GET"]);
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
    assert.equal(requests[2]?.searchParams.get("instrument"), "miniPXI");
    assert.equal(requests[2]?.searchParams.get("approved"), "true");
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
                                episodeIds: ["episode-1"],
                                workspaceId,
                                kind: "discovery",
                                status: "complete",
                                createdAt: "2026-10-17T12:00:00.000Z",
                                observationCount: 0,
                                interpretationCount: 0,
                                episodeCounts: [{ episodeId: "episode-1", observationCount: 0, interpretationCount: 0 }],
                                headline: "Review headline",
                                summary: "Review summary.",
                                hypotheses: [],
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
    const episode = EPISODE_RECORD;
    const discoveryReview = {
        schema: PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
        analysisKind: "discovery",
        reviewId: "discovery-review-1",
        version: 1,
        workspaceId,
        episodes: [{ batchId: "batch-1", episodeId: "episode-1" }],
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
        chronologicalSummary: "A visible control was recorded.",
        observations: [
            {
                hypothesisId: "obs-1",
                status: "hypothesis",
                text: "A visible control was available.",
                evidenceRefs: [{ kind: "episode", id: "episode-1", episodeId: "episode-1" }]
            }
        ],
        interpretations: [],
        alternativeExplanations: [],
        crossSessionContext: [],
        experiments: [],
        measures: null,
        evidenceRefs: [{ kind: "episode", id: "episode-1" }],
        createdAt: "2026-10-17T12:00:00.000Z",
        status: "hypothesis"
    };
    const detail = {
        schema: "autodev-control-playtesting-detail-v6",
        workspaceId,
        resource: "episode",
        readOnly: true,
        record: episode,
        latestDiscoveryReview: discoveryReview,
        launch: EPISODE_LAUNCH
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
        assert.deepEqual(result.data.latestDiscoveryReview, discoveryReview);
        assert.deepEqual(result.data.launch, EPISODE_LAUNCH);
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
                    record: EPISODE_RECORD,
                    latestDiscoveryReview: null
                }
            })) as typeof fetch
    });
    assert.equal(stale.kind, "invalid-response");
    if (stale.kind === "invalid-response") {
        assert.match(stale.message, /detail-v6/u);
    }

    const withoutLaunch = await fetchPlaytestingEpisode(workspaceId, "episode-1", config, {
        fetchImpl: (async () =>
            response({
                ok: true,
                data: {
                    schema: "autodev-control-playtesting-detail-v6",
                    workspaceId,
                    resource: "episode",
                    readOnly: true,
                    record: EPISODE_RECORD,
                    latestDiscoveryReview: null,
                    launch: null
                }
            })) as typeof fetch
    });
    assert.equal(withoutLaunch.kind, "invalid-response");
});

test("a comparison is read by id through the generated readComparison operation", async () => {
    const comparisonId = "comparison-experiment-9";
    const requested: string[] = [];
    const answer = (status: number, body: unknown) =>
        (async (input: Parameters<typeof fetch>[0]) => {
            requested.push(input instanceof Request ? input.url : String(input));
            return Response.json(body, { status });
        }) as typeof fetch;
    const stored = { schema: "autodev-playtest-comparison-v1", workspaceId, comparisonId, revision: 2 };
    const found = await fetchPlaytestingComparison(workspaceId, comparisonId, config, {
        fetchImpl: answer(200, { ok: true, data: stored, meta: { command: "playtest.readComparison", duration: "0ms" } })
    });
    assert.deepEqual(found, { kind: "ok", data: stored });
    const url = new URL(requested[0]!);
    assert.equal(url.pathname, "/control/operations/playtesting/readComparison");
    assert.deepEqual(Object.fromEntries(url.searchParams), { workspaceId, comparisonId });

    const missing = await fetchPlaytestingComparison(workspaceId, comparisonId, config, {
        fetchImpl: answer(404, { error: { code: "autodev_control_playtesting_comparison_not_found", message: "The comparison was not found." } })
    });
    assert.deepEqual(missing, { kind: "ok", data: null }, "a comparison that does not exist reads as none, not as a failed read");

    const unavailable = await fetchPlaytestingComparison(workspaceId, comparisonId, config, {
        fetchImpl: answer(503, {
            error: { code: "autodev_control_playtesting_source_unavailable", message: "The Playtesting data source is unavailable." }
        })
    });
    assert.equal(unavailable.kind, "http-error");

    const another = await fetchPlaytestingComparison(workspaceId, comparisonId, config, {
        fetchImpl: answer(200, {
            ok: true,
            data: { ...stored, comparisonId: "comparison-experiment-1" },
            meta: { command: "playtest.readComparison", duration: "0ms" }
        })
    });
    assert.equal(another.kind, "invalid-response", "a response for another comparison is not rendered as the one named");
});

test("a page of sessions reads its verified-finding counts through the generated countFindingsByEpisode operation", async () => {
    const requests: { readonly url: string; readonly method: string; readonly body: unknown }[] = [];
    const answer = (status: number, body: unknown) =>
        (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const upstream = input instanceof Request ? input.clone() : new Request(input, init);
            requests.push({ url: upstream.url, method: upstream.method, body: await upstream.json() });
            return Response.json(body, { status });
        }) as typeof fetch;
    const counts = {
        schema: "autodev-control-playtesting-episode-finding-counts-v1",
        workspaceId,
        counts: [
            { episodeId: "episode-2", findingCount: 1 },
            { episodeId: "episode-1", findingCount: 0 }
        ]
    };
    const ok = (data: unknown) => answer(200, { ok: true, data, meta: { command: "playtest.countFindingsByEpisode", duration: "0ms" } });

    const read = await fetchPlaytestingEpisodeFindingCounts(workspaceId, ["episode-2", "episode-1"], config, { fetchImpl: ok(counts) });
    assert.deepEqual(read, { kind: "ok", data: counts });
    assert.equal(new URL(requests[0]!.url).pathname, "/control/operations/playtesting/countFindingsByEpisode");
    assert.equal(requests[0]!.method, "POST");
    assert.deepEqual(requests[0]!.body, { workspaceId, episodeIds: ["episode-2", "episode-1"] });

    // An empty page asks nothing.
    const empty = await fetchPlaytestingEpisodeFindingCounts(workspaceId, [], config, { fetchImpl: ok(counts) });
    assert.deepEqual(empty, { kind: "ok", data: { ...counts, counts: [] } });
    assert.equal(requests.length, 1);

    // Counts that are not for exactly these sessions, in this order, would land on the wrong rows.
    for (const answered of [
        { ...counts, counts: [...counts.counts].reverse() },
        { ...counts, counts: counts.counts.slice(0, 1) },
        { ...counts, workspaceId: "other/game" }
    ]) {
        const refused = await fetchPlaytestingEpisodeFindingCounts(workspaceId, ["episode-2", "episode-1"], config, { fetchImpl: ok(answered) });
        assert.equal(refused.kind, "invalid-response");
    }

    const unavailable = await fetchPlaytestingEpisodeFindingCounts(workspaceId, ["episode-2"], config, {
        fetchImpl: answer(503, {
            error: { code: "autodev_control_playtesting_source_unavailable", message: "The Playtesting data source is unavailable." }
        })
    });
    assert.equal(unavailable.kind, "http-error");
});

test("Playtesting episode detail preserves generated operation failures", async () => {
    const unavailable = await fetchPlaytestingEpisode(workspaceId, "episode-1", config, {
        fetchImpl: (async () =>
            Response.json(
                { error: { code: "autodev_control_playtesting_episode_launch_unavailable", message: "Launch unavailable." } },
                { status: 503 }
            )) as typeof fetch
    });
    assert.equal(unavailable.kind, "http-error");
    if (unavailable.kind !== "http-error") {
        return;
    }

    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.code, "autodev_control_playtesting_episode_launch_unavailable");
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
