import assert from "node:assert/strict";
import test from "node:test";

import { formatReviewVerdict, PULL_REQUEST_CHECK_GRACE_MS } from "@simulatorlife/autodev-core";

import type { PullRequestError } from "../src/delivery/github-request.ts";
import { readPullRequestGate } from "../src/delivery/pull-request-gate.ts";
import { readPullRequestState } from "../src/delivery/pull-request-state.ts";

const HEAD = "a".repeat(40);
const COORDINATES = { owner: "owner", repository: "repo", number: 7 } as const;
const TOKEN = "github-test-token";

type Rollup = {
    readonly state: string;
    readonly contexts: { readonly pageInfo: { readonly hasNextPage: boolean }; readonly nodes: readonly unknown[] };
};

const rollup = (state: string, nodes: readonly unknown[] = []): Rollup => ({ state, contexts: { pageInfo: { hasNextPage: false }, nodes } });

function answer(overrides: Readonly<Record<string, unknown>> = {}, statusCheckRollup: Rollup | null = rollup("SUCCESS")) {
    return {
        data: {
            repository: {
                pullRequest: {
                    number: 7,
                    url: "https://github.com/owner/repo/pull/7",
                    state: "OPEN",
                    isDraft: false,
                    isCrossRepository: false,
                    mergeable: "MERGEABLE",
                    reviewDecision: null,
                    baseRefName: "main",
                    headRefName: "autodev/fix-login",
                    headRefOid: HEAD,
                    reviews: {
                        pageInfo: { hasPreviousPage: false },
                        nodes: [
                            { body: formatReviewVerdict({ verdict: "approve", head: HEAD, round: 1 }), viewerDidAuthor: true, commit: { oid: HEAD } }
                        ]
                    },
                    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
                    commits: { nodes: [{ commit: { oid: HEAD, committedDate: "2026-12-31T00:00:00Z", statusCheckRollup } }] },
                    ...overrides
                }
            }
        }
    };
}

const respond =
    (body: unknown, status = 200): typeof fetch =>
    async () =>
        Response.json(body, { status });

const read = (fetchFunction: typeof fetch) => readPullRequestState(COORDINATES, { token: TOKEN, fetchFn: fetchFunction });

test("one read-only request returns the pull request's state", async () => {
    const requests: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
    const state = await read(async (input, init) => {
        requests.push({ url: String(input), init });
        return Response.json(
            answer(
                {},
                rollup("FAILURE", [
                    { __typename: "CheckRun", name: "gates", conclusion: "FAILURE", detailsUrl: "https://github.com/run/1" },
                    { __typename: "CheckRun", name: "lint", conclusion: "SUCCESS", detailsUrl: null },
                    { __typename: "CheckRun", name: "optional", conclusion: "SKIPPED", detailsUrl: null },
                    { __typename: "CheckRun", name: "slow", conclusion: null, detailsUrl: null },
                    { __typename: "StatusContext", context: "deploy", state: "ERROR", targetUrl: null },
                    { __typename: "StatusContext", context: "queued", state: "PENDING", targetUrl: null }
                ])
            )
        );
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, "https://api.github.com/graphql");
    assert.equal(requests[0]?.init?.redirect, "error");
    const body = JSON.parse(String(requests[0]?.init?.body)) as { readonly query: string; readonly variables: unknown };
    assert.match(body.query, /^\s*query /u);
    assert.deepEqual(body.variables, { owner: "owner", name: "repo", number: 7 });
    assert.deepEqual(state.checks, {
        state: "failure",
        failing: [
            { name: "gates", conclusion: "FAILURE", url: "https://github.com/run/1" },
            { name: "deploy", conclusion: "ERROR", url: null }
        ]
    });
    assert.equal(state.isComplete, true);
    assert.equal(state.reviews[0]?.isOwn, true);
});

test("a read that did not reach the end of a list says so", async () => {
    const truncated = { pageInfo: { hasNextPage: true }, nodes: [] };
    const answers = [
        answer({ reviewThreads: truncated }),
        answer({ reviews: { pageInfo: { hasPreviousPage: true }, nodes: [] } }),
        answer({}, { state: "SUCCESS", contexts: truncated })
    ];
    for (const body of answers) {
        const state = await read(respond(body));
        assert.equal(state.isComplete, false);
    }
});

test("a failed read is typed and never repeats the token", async () => {
    const otherHead = { commits: { nodes: [{ commit: { oid: "b".repeat(40), committedDate: "2026-12-31T00:00:00Z", statusCheckRollup: null } }] } };
    const cases: readonly (readonly [typeof fetch, PullRequestError["reason"]])[] = [
        [respond({ message: TOKEN }, 401), "unauthorized"],
        [respond({}, 502), "unavailable"],
        [respond({ data: { repository: null }, errors: [{ type: "NOT_FOUND", message: TOKEN }] }), "not_found"],
        [respond({ data: { repository: { pullRequest: null } } }), "not_found"],
        [respond({ data: null, errors: [{ type: "FORBIDDEN", message: TOKEN }] }), "unauthorized"],
        [respond({ data: null, errors: [{ message: TOKEN }] }), "unavailable"],
        [respond(answer({ mergeable: "MAYBE" })), "unavailable"],
        [respond(answer(otherHead)), "unavailable"],
        [() => Promise.reject(new Error(TOKEN)), "unavailable"]
    ];
    for (const [fetchFunction, reason] of cases) {
        await assert.rejects(read(fetchFunction), (error: PullRequestError) => {
            assert.equal(error.reason, reason);
            assert.equal(error.message.includes(TOKEN), false);
            return true;
        });
    }
});

/**
A clock that moves only while the wait sleeps.
*/
function waiting(rollups: readonly (Rollup | null)[], waitMs: number) {
    const sleeps: number[] = [];
    let now = Date.parse("2026-12-31T06:00:00Z");
    let reads = 0;
    const gate = readPullRequestGate(
        () => {
            const current = rollups[Math.min(reads, rollups.length - 1)] ?? null;
            reads += 1;
            return read(respond(answer({}, current)));
        },
        {
            baseBranch: "main",
            waitMs,
            now: () => now,
            sleep: async (ms) => {
                sleeps.push(ms);
                now += ms;
            }
        }
    );
    return { gate, sleeps };
}

test("a wait ends with the checks, reading less often as it goes on", async () => {
    const pending = rollup("PENDING");
    const { gate, sleeps } = waiting([pending, pending, pending, pending, rollup("SUCCESS")], 30 * 60_000);
    const result = await gate;
    assert.equal(result.decision, "merge");
    assert.equal(result.didTimeOut, false);
    assert.deepEqual(sleeps, [15_000, 30_000, 60_000, 60_000]);
});

test("a wait that runs out reports that the checks are still running", async () => {
    const { gate, sleeps } = waiting([rollup("PENDING")], 20_000);
    const result = await gate;
    assert.deepEqual([result.decision, result.didTimeOut], ["wait", true]);
    assert.deepEqual(sleeps, [15_000, 5000]);
});

test("without a wait, the pull request is read once", async () => {
    const { gate, sleeps } = waiting([rollup("PENDING")], 0);
    assert.deepEqual([(await gate).decision, (await gate).didTimeOut, sleeps], ["wait", false, []]);
});

test("a head without checks gets time to receive them, then is blocked", async () => {
    const appearing = waiting([null, rollup("PENDING"), rollup("SUCCESS")], 30 * 60_000);
    assert.equal((await appearing.gate).decision, "merge");

    const missing = waiting([null], 30 * 60_000);
    const result = await missing.gate;
    assert.deepEqual([result.decision, result.reasons], ["blocked", ["the repository reports no checks for this head"]]);
    assert.ok(missing.sleeps.reduce((sum, ms) => sum + ms, 0) >= PULL_REQUEST_CHECK_GRACE_MS);
});
