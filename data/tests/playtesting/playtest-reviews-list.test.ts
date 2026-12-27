import assert from "node:assert/strict";
import test from "node:test";

import {
    type PlaytestDiscoverySessionReview,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA
} from "@simulatorlife/autodev-core";

import { type PlaytestListOptions, PlaytestRepository, type PlaytestReviewSummary } from "../../src/playtesting/index.ts";

const WORKSPACE_A = "workspace-a/game";
const WORKSPACE_B = "workspace-b/game";
const EPISODE_A = "episode-00001";
const EPISODE_B = "episode-00002";

/**
One indexed review row as `playtest_reviews` holds it.
*/
interface StoredReviewRow {
    readonly workspace_id: string;
    readonly episode_id: string;
    readonly episode_ids: readonly string[];
    readonly review_id: string;
    readonly version: number;
    readonly author_role: string;
    readonly measurement_version: string;
    readonly created_at: string;
    readonly payload_json: string;
}

function storedRow(options: {
    readonly workspaceId?: string;
    readonly episodeId: string;
    readonly reviewId: string;
    readonly version?: number;
    readonly createdAt: string;
    readonly payload: Record<string, unknown>;
}): StoredReviewRow {
    return {
        workspace_id: options.workspaceId ?? WORKSPACE_A,
        episode_id: options.episodeId,
        episode_ids: [options.episodeId],
        review_id: options.reviewId,
        version: options.version ?? 1,
        author_role: "playtest-analyst",
        measurement_version: "measurement-v1",
        created_at: options.createdAt,
        payload_json: JSON.stringify(options.payload)
    };
}

interface PayloadOptions {
    readonly reviewId: string;
    readonly episodeId: string;
    readonly workspaceId?: string;
    readonly version?: number;
    readonly observations?: readonly unknown[];
    readonly interpretations?: readonly unknown[];
    readonly findings?: readonly unknown[];
    readonly chronologicalSummary?: string;
    readonly status?: string;
    readonly evidenceRefs?: readonly unknown[];
}

function discoveryPayload(options: PayloadOptions): Record<string, unknown> {
    const payload: Record<string, unknown> = {
        schema: PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
        analysisKind: "discovery",
        reviewId: options.reviewId,
        version: options.version ?? 1,
        workspaceId: options.workspaceId ?? WORKSPACE_A,
        episodes: [{ batchId: "batch-visual-1", episodeId: options.episodeId }],
        createdAt: "2026-10-01T00:00:00.000Z"
    };
    if (options.chronologicalSummary !== undefined) {
        payload.chronologicalSummary = options.chronologicalSummary;
    }
    if (options.observations !== undefined) payload.observations = options.observations;
    if (options.interpretations !== undefined) {
        payload.interpretations = options.interpretations;
    }
    if (options.findings !== undefined) payload.findings = options.findings;
    if (options.status !== undefined) payload.status = options.status;
    if (options.evidenceRefs !== undefined) payload.evidenceRefs = options.evidenceRefs;
    return payload;
}

function compareRows(a: StoredReviewRow, b: StoredReviewRow): number {
    if (a.created_at !== b.created_at) {
        return a.created_at < b.created_at ? 1 : -1;
    }
    if (a.review_id === b.review_id) return 0;
    return a.review_id < b.review_id ? 1 : -1;
}

/**
A fake ClickHouse endpoint for the review table.

It answers exactly what the review list asks for: workspace scope, the
optional episode and kind filters, the latest-version fold, the keyset
cursor and the population count.
*/
function makeReviewClickHouseFetch(seed: readonly StoredReviewRow[] = []) {
    const table: StoredReviewRow[] = [...seed];
    const calls: URL[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        calls.push(url);
        const query = url.searchParams.get("query") ?? "";
        if (query.startsWith("INSERT INTO ")) {
            const lines = String(init?.body ?? "").split("\n");
            for (const line of lines) {
                if (line.length === 0) continue;
                table.push(JSON.parse(line) as StoredReviewRow);
            }
            return new Response("", { status: 200 });
        }

        const workspaceId = url.searchParams.get("param_workspaceId") ?? "";
        const episodeId = url.searchParams.get("param_episodeId");
        let filtered = table.filter((row) => row.workspace_id === workspaceId);
        if (episodeId !== null) {
            filtered = filtered.filter((row) => row.episode_ids.includes(episodeId));
        }

        const latest = new Map<string, StoredReviewRow>();
        for (const row of filtered) {
            const key = `${row.workspace_id}|${row.review_id}`;
            const current = latest.get(key);
            if (current === undefined || row.version > current.version) {
                latest.set(key, row);
            }
        }
        if (query.includes("count() AS total")) {
            return Response.json({ total: String(latest.size) }, { status: 200 });
        }

        const cursorOrderedAt = url.searchParams.get("param_cursorOrderedAt");
        const cursorTiebreakId = url.searchParams.get("param_cursorTiebreakId");
        let ordered = latest.values().toArray().sort(compareRows);
        if (cursorOrderedAt !== null && cursorTiebreakId !== null) {
            ordered = ordered.filter(
                (row) => row.created_at < cursorOrderedAt || (row.created_at === cursorOrderedAt && row.review_id < cursorTiebreakId)
            );
        }
        const limit = Number(url.searchParams.get("param_limit") ?? "500");
        return new Response(
            ordered
                .slice(0, limit)
                .map((row) => JSON.stringify(row))
                .join("\n"),
            { status: 200 }
        );
    };
    return { fetchImpl, calls, table };
}

function claim(text: string): Record<string, unknown> {
    return {
        text,
        evidenceRefs: [{ kind: "episode", id: EPISODE_A }]
    };
}

/**
A page request that resumes at the cursor only when there is one.
*/
function pageOptions(cursor: string | null): PlaytestListOptions {
    return cursor === null ? { limit: 2 } : { limit: 2, cursor };
}

test("the review list is workspace scoped and never returns another workspace's reviews", async () => {
    const workspaceInterpretation = claim("Workspace A interpretation");
    const secondReviewInterpretation = claim("Workspace A second review");
    const foreignInterpretation = claim("Foreign workspace interpretation");
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-a",
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-a",
                episodeId: EPISODE_A,
                interpretations: [workspaceInterpretation]
            })
        }),
        storedRow({
            episodeId: EPISODE_B,
            reviewId: "review-b",
            createdAt: "2026-10-02 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-b",
                episodeId: EPISODE_B,
                interpretations: [secondReviewInterpretation]
            })
        }),
        storedRow({
            workspaceId: WORKSPACE_B,
            episodeId: EPISODE_A,
            reviewId: "review-foreign",
            createdAt: "2026-10-03 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-foreign",
                episodeId: EPISODE_A,
                workspaceId: WORKSPACE_B,
                interpretations: [foreignInterpretation]
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });

    assert.equal(page.total, 2);
    assert.deepEqual(
        page.rows.map((row) => row.reviewId),
        ["review-b", "review-a"]
    );
    assert.ok(page.rows.every((row) => row.workspaceId === WORKSPACE_A));
    for (const call of fake.calls) {
        assert.equal(call.searchParams.get("param_workspaceId"), WORKSPACE_A);
    }
});

test("the review list keeps only the latest version of each review", async () => {
    const firstInterpretation = claim("First interpretation");
    const secondInterpretation = claim("Second interpretation");
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-versioned",
            version: 1,
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-versioned",
                episodeId: EPISODE_A,
                version: 1,
                interpretations: [firstInterpretation]
            })
        }),
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-versioned",
            version: 2,
            createdAt: "2026-10-02 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-versioned",
                episodeId: EPISODE_A,
                version: 2,
                interpretations: [secondInterpretation]
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });

    assert.equal(page.total, 1);
    assert.equal(page.rows.length, 1);
    assert.equal(page.rows[0]!.headline, "Second interpretation");
});

test("a review summary counts the observations, interpretations and findings of a review", async () => {
    const firstObservation = claim("Observation one");
    const secondObservation = claim("Observation two");
    const firstInterpretation = claim("Interpretation one");
    const secondInterpretation = claim("Interpretation two");
    const thirdInterpretation = claim("Interpretation three");
    const evidenceReferences = [
        { kind: "episode", id: EPISODE_A },
        { kind: "frame", id: "frame-1" },
        { kind: "frame", id: "frame-1" },
        { kind: "frame", id: "frame-2" },
        { kind: "frame", id: "frame-3" },
        { kind: "frame", id: "frame-4" },
        { kind: "frame", id: "frame-5" },
        { kind: "frame", id: "frame-6" },
        { kind: "frame", id: "frame-7" },
        { kind: "frame", id: "frame-8" },
        { kind: "frame", id: "frame-9" },
        { kind: "review", id: "review-other" }
    ];
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-counted",
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-counted",
                episodeId: EPISODE_A,
                chronologicalSummary: "The analyst concluded the race was lost.",
                status: "corroborated",
                observations: [firstObservation, secondObservation],
                interpretations: [firstInterpretation, secondInterpretation, thirdInterpretation],
                findings: [{ findingId: "finding-1" }],
                evidenceRefs: evidenceReferences
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });
    const summary = page.rows[0]!;

    assert.equal(summary.observationCount, 2);
    assert.equal(summary.interpretationCount, 3);
    assert.equal(summary.findingCount, 1);
    assert.equal(summary.status, "corroborated");
    assert.equal(summary.headline, "Interpretation one");
    assert.equal(summary.summary, "The analyst concluded the race was lost.");
    assert.equal(summary.createdAt, "2026-10-01T00:00:00.000Z");
    // Twelve citations collapse to eight distinct ones: the duplicate frame is
    // dropped and the list row stops at the bounded number of references.
    assert.equal(summary.evidenceRefs.length, 8);
    assert.deepEqual(
        summary.evidenceRefs.map((reference) => reference.id),
        [EPISODE_A, "frame-1", "frame-2", "frame-3", "frame-4", "frame-5", "frame-6", "frame-7"]
    );
});

test("a review headline falls back from interpretations to observations to the summary", async () => {
    const observationHeadline = claim("Observation headline");
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-observation-headline",
            createdAt: "2026-10-03 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-observation-headline",
                episodeId: EPISODE_A,
                chronologicalSummary: "The chronological summary of the review.",
                observations: [observationHeadline]
            })
        }),
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-summary-headline",
            createdAt: "2026-10-02 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-summary-headline",
                episodeId: EPISODE_A,
                chronologicalSummary: "The chronological summary of the review."
            })
        }),
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-empty-headline",
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-empty-headline",
                episodeId: EPISODE_A
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });

    assert.deepEqual(
        page.rows.map((row) => row.headline),
        ["Observation headline", "The chronological summary of the review.", ""]
    );
});

test("a review payload without the optional keys degrades instead of failing", async () => {
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-sparse",
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-sparse",
                episodeId: EPISODE_A
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });
    const summary = page.rows[0]!;

    assert.equal(summary.observationCount, 0);
    assert.equal(summary.interpretationCount, 0);
    assert.equal(summary.findingCount, 0);
    assert.equal(summary.status, "");
    assert.equal(summary.summary, "");
    assert.equal(summary.headline, "");
    assert.deepEqual(summary.evidenceRefs, []);
});

test("review paging resumes at the cursor and stops on the last page", async () => {
    const fake = makeReviewClickHouseFetch(
        [1, 2, 3, 4, 5].map((index) =>
            storedRow({
                episodeId: EPISODE_A,
                reviewId: `review-${index}`,
                createdAt: `2026-10-0${index} 00:00:00.000`,
                payload: discoveryPayload({
                    reviewId: `review-${index}`,
                    episodeId: EPISODE_A,
                    interpretations: [claim(`Interpretation ${index}`)]
                })
            })
        )
    );
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const first = await repository.listReviews({ workspaceId: WORKSPACE_A }, { limit: 2 });
    assert.equal(first.total, 5);
    assert.deepEqual(
        first.rows.map((row) => row.reviewId),
        ["review-5", "review-4"]
    );
    assert.notEqual(first.nextCursor, null);

    const second = await repository.listReviews({ workspaceId: WORKSPACE_A }, pageOptions(first.nextCursor));
    assert.deepEqual(
        second.rows.map((row) => row.reviewId),
        ["review-3", "review-2"]
    );
    assert.notEqual(second.nextCursor, null);

    const third = await repository.listReviews({ workspaceId: WORKSPACE_A }, pageOptions(second.nextCursor));
    assert.deepEqual(
        third.rows.map((row) => row.reviewId),
        ["review-1"]
    );
    assert.equal(third.nextCursor, null);

    // The cursor reached the query as a bound parameter, not as query text.
    const cursorCalls = fake.calls.filter((call) => call.searchParams.has("param_cursorOrderedAt"));
    assert.equal(cursorCalls.length, 2);
    assert.equal(cursorCalls[0]!.searchParams.get("param_cursorTiebreakId"), "review-4");
    assert.equal(cursorCalls[1]!.searchParams.get("param_cursorTiebreakId"), "review-2");
});

test("countReviews agrees with the listed review population", async () => {
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-a",
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-a",
                episodeId: EPISODE_A
            })
        }),
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-b",
            createdAt: "2026-10-02 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-b",
                episodeId: EPISODE_A
            })
        }),
        storedRow({
            episodeId: EPISODE_B,
            reviewId: "review-c",
            createdAt: "2026-10-03 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-c",
                episodeId: EPISODE_B
            })
        }),
        storedRow({
            workspaceId: WORKSPACE_B,
            episodeId: EPISODE_A,
            reviewId: "review-foreign",
            createdAt: "2026-10-04 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-foreign",
                episodeId: EPISODE_A,
                workspaceId: WORKSPACE_B
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    assert.equal(await repository.countReviews({ workspaceId: WORKSPACE_A }), 3);
    assert.equal(await repository.countReviews({ workspaceId: WORKSPACE_B }), 1);
    assert.equal(
        await repository.countReviews({
            workspaceId: WORKSPACE_A,
            episodeId: EPISODE_A
        }),
        2
    );
    assert.equal(
        await repository.countReviews({
            workspaceId: WORKSPACE_A,
            episodeId: EPISODE_B
        }),
        1
    );

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });
    assert.equal(page.total, await repository.countReviews({ workspaceId: WORKSPACE_A }));
    assert.equal(page.rows.length, page.total);
});

test("a persisted discovery review is listed from its canonical payload", async () => {
    const fake = makeReviewClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    const episodeEvidence = { kind: "episode", id: EPISODE_A } as const;

    const discovery: PlaytestDiscoverySessionReview = {
        schema: PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
        analysisKind: "discovery",
        reviewId: "discovery-review-canonical",
        version: 1,
        workspaceId: WORKSPACE_A,
        episodes: [{ batchId: "batch-visual-1", episodeId: EPISODE_A }],
        supersedes: null,
        evidencePacket: {
            packetId: "discovery-packet-1",
            artifact: {
                artifactId: "discovery-packet-artifact-1",
                sha256: "2".repeat(64),
                bytes: 512,
                mediaType: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE
            }
        },
        authorRole: "playtest-analyst",
        authorId: "analyst-1",
        measurementVersion: "playtesting-measurement-v2",
        chronologicalSummary: "The setup screen exposed two visible stage choices.",
        observations: [
            {
                hypothesisId: "observation-1",
                status: "hypothesis",
                text: "Two stage choices were visible.",
                evidenceRefs: [{ ...episodeEvidence, episodeId: episodeEvidence.id }]
            }
        ],
        interpretations: [
            {
                hypothesisId: "interpretation-1",
                status: "not-observed",
                text: "The selected stage's effect was not observed.",
                evidenceRefs: [{ ...episodeEvidence, episodeId: episodeEvidence.id }]
            }
        ],
        alternativeExplanations: [],
        crossSessionContext: [],
        experiments: [],
        measures: null,
        evidenceRefs: [episodeEvidence],
        createdAt: "2026-10-02T00:00:00.000Z",
        status: "hypothesis"
    };

    await repository.insertDiscoveryReview(discovery);

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });
    const summaries: readonly PlaytestReviewSummary[] = page.rows;

    assert.equal(page.total, 1);
    assert.deepEqual(
        summaries.map((row) => [row.reviewId, row.kind, row.headline]),
        [["discovery-review-canonical", "discovery", "The selected stage's effect was not observed."]]
    );
    assert.deepEqual(
        summaries.map((row) => [row.observationCount, row.interpretationCount, row.findingCount, row.createdAt]),
        [[1, 1, 0, "2026-10-02T00:00:00.000Z"]]
    );
    assert.deepEqual(summaries[0]!.episodeCounts, [{ episodeId: EPISODE_A, observationCount: 1, interpretationCount: 1 }]);
    assert.deepEqual(summaries[0]!.evidenceRefs, [episodeEvidence]);

    // A review of two episodes counts, for each, the claims that cite that
    // episode's evidence; a claim citing both counts for both, and the
    // review's own counts stay the review's.
    const cite = (episodeId: string) => ({ kind: "episode" as const, id: episodeId, episodeId });
    const citingClaim = (hypothesisId: string, ...episodeIds: string[]) => ({
        hypothesisId,
        status: "hypothesis" as const,
        text: "The stage choice stayed on screen after it was selected.",
        evidenceRefs: episodeIds.map(cite)
    });
    await repository.insertDiscoveryReview({
        ...discovery,
        reviewId: "discovery-review-siblings",
        episodes: [
            { batchId: "batch-visual-1", episodeId: EPISODE_A },
            { batchId: "batch-visual-1", episodeId: EPISODE_B }
        ],
        observations: [citingClaim("observation-a", EPISODE_A), citingClaim("observation-b", EPISODE_B), citingClaim("observation-b2", EPISODE_B)],
        interpretations: [citingClaim("interpretation-a", EPISODE_A)],
        crossSessionContext: [citingClaim("cross-1", EPISODE_A, EPISODE_B)],
        evidenceRefs: [episodeEvidence, { kind: "episode", id: EPISODE_B }],
        createdAt: "2026-10-03T00:00:00.000Z"
    });
    const siblings = (await repository.listReviews({ workspaceId: WORKSPACE_A })).rows.find((row) => row.reviewId === "discovery-review-siblings");
    assert.ok(siblings);
    assert.deepEqual([siblings.observationCount, siblings.interpretationCount], [3, 1]);
    assert.deepEqual(siblings.episodeCounts, [
        { episodeId: EPISODE_A, observationCount: 1, interpretationCount: 1 },
        { episodeId: EPISODE_B, observationCount: 2, interpretationCount: 0 }
    ]);
});

test("the headline leads with a claim the analyst asserted, not one they could not confirm", async () => {
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-mixed-claims",
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-mixed-claims",
                episodeId: EPISODE_A,
                interpretations: [
                    {
                        hypothesisId: "int-not-observed",
                        status: "not observed",
                        text: "The effect of the selected stage was not observed.",
                        evidenceRefs: [{ kind: "episode", id: EPISODE_A }]
                    },
                    {
                        hypothesisId: "int-asserted",
                        status: "hypothesis",
                        text: "The stage selection may not have been applied.",
                        evidenceRefs: [{ kind: "episode", id: EPISODE_A }]
                    }
                ]
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });

    assert.equal(page.rows[0]!.headline, "The stage selection may not have been applied.");
});

test("the review carries the analyst's claims with the status each one holds", async () => {
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-with-claims",
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-with-claims",
                episodeId: EPISODE_A,
                interpretations: [
                    {
                        hypothesisId: "int-1",
                        status: "hypothesis",
                        text: "The first claim the analyst asserted.",
                        evidenceRefs: [{ kind: "episode", id: EPISODE_A }]
                    },
                    {
                        hypothesisId: "int-2",
                        status: "not observed",
                        text: "The second claim the analyst could not confirm.",
                        evidenceRefs: [{ kind: "episode", id: EPISODE_A }]
                    }
                ]
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });

    assert.deepEqual(page.rows[0]!.hypotheses, [
        {
            hypothesisId: "int-1",
            text: "The first claim the analyst asserted.",
            status: "hypothesis"
        },
        {
            hypothesisId: "int-2",
            text: "The second claim the analyst could not confirm.",
            status: "not observed"
        }
    ]);
});

test("a finding's evidence status is read from the payload, not assumed", async () => {
    const interpretation = claim("An interpretation");
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-with-findings",
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-with-findings",
                episodeId: EPISODE_A,
                interpretations: [interpretation],
                findings: [
                    {
                        findingId: "finding-verified",
                        title: "The verified defect",
                        evidenceStatus: "verified"
                    },
                    {
                        findingId: "finding-unreadable",
                        title: "The finding with an unreadable status",
                        evidenceStatus: "not a status the product knows"
                    }
                ]
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });

    assert.deepEqual(page.rows[0]!.findings, [
        {
            findingId: "finding-verified",
            title: "The verified defect",
            evidenceStatus: "verified"
        },
        {
            findingId: "finding-unreadable",
            title: "The finding with an unreadable status",
            evidenceStatus: "not observed"
        }
    ]);
});

test("bounded review text is cut on a word boundary, not mid-word", async () => {
    const long = `${"a".repeat(230)} the sentence continues past the bound`;
    const veryLong = `${"b".repeat(600)} the summary continues past its bound`;
    const interpretation = claim(long);
    const fake = makeReviewClickHouseFetch([
        storedRow({
            episodeId: EPISODE_A,
            reviewId: "review-long-text",
            createdAt: "2026-10-01 00:00:00.000",
            payload: discoveryPayload({
                reviewId: "review-long-text",
                episodeId: EPISODE_A,
                interpretations: [interpretation],
                chronologicalSummary: veryLong
            })
        })
    ]);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    const page = await repository.listReviews({ workspaceId: WORKSPACE_A });
    const row = page.rows[0]!;

    // The cut lands after a whole word: "the" is the last complete word
    // before the bound, and "sentence" is not half-written.
    assert.equal(row.headline, `${"a".repeat(230)} the…`);
    assert.equal(row.summary, `${"b".repeat(599)}…`);
    assert.ok(row.headline.length <= 240);
    assert.ok(row.summary.length <= 600);
});
