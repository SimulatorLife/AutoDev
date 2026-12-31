/**
Reads one pull request from GitHub as the facts the merge decision needs.

One bounded GraphQL request returns everything, so the head, its reviews and
its checks come from the same moment. The query only reads.
*/
import type { PullRequestCheck, PullRequestState } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { type GithubRequestOptions, PullRequestError, queryGithub } from "./github-request.ts";

const PULL_REQUEST_QUERY = `
query PullRequestDelivery($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number url state isDraft isCrossRepository mergeable reviewDecision
      baseRefName headRefName headRefOid
      reviews(last: 100) {
        pageInfo { hasPreviousPage }
        nodes { body viewerDidAuthor commit { oid } }
      }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          id path line isResolved
          opening: comments(first: 1) { nodes { body viewerDidAuthor } }
          comments(last: 1) { nodes { body viewerDidAuthor } }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            oid committedDate
            statusCheckRollup {
              state
              contexts(first: 100) {
                pageInfo { hasNextPage }
                nodes {
                  __typename
                  ... on CheckRun { name conclusion detailsUrl }
                  ... on StatusContext { context state targetUrl }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

const nextPageSchema = z.object({ hasNextPage: z.boolean() });
const previousPageSchema = z.object({ hasPreviousPage: z.boolean() });
const nullableTextSchema = z.string().nullable();

const checkRunSchema = z.object({
    __typename: z.literal("CheckRun"),
    name: z.string(),
    conclusion: nullableTextSchema,
    detailsUrl: nullableTextSchema
});
const statusContextSchema = z.object({
    __typename: z.literal("StatusContext"),
    context: z.string(),
    state: z.string(),
    targetUrl: nullableTextSchema
});
const checkContextSchema = z.discriminatedUnion("__typename", [checkRunSchema, statusContextSchema]);
const checkContextsSchema = z.object({ pageInfo: nextPageSchema, nodes: z.array(checkContextSchema) });
const checkRollupSchema = z.object({
    state: z.enum(["SUCCESS", "PENDING", "EXPECTED", "FAILURE", "ERROR"]),
    contexts: checkContextsSchema
});

const commentSchema = z.object({ body: z.string(), viewerDidAuthor: z.boolean() });
const reviewedCommitSchema = z.object({ oid: z.string() });
const reviewSchema = commentSchema.extend({ commit: reviewedCommitSchema.nullable() });
const threadCommentsSchema = z.object({ nodes: z.array(commentSchema) });
const threadSchema = z.object({
    id: z.string(),
    path: z.string(),
    line: z.int().nullable(),
    isResolved: z.boolean(),
    opening: threadCommentsSchema,
    comments: threadCommentsSchema
});
const commitSchema = z.object({
    oid: z.string(),
    committedDate: z.iso.datetime(),
    statusCheckRollup: checkRollupSchema.nullable()
});
const commitNodeSchema = z.object({ commit: commitSchema });

const pullRequestSchema = z.object({
    number: z.int(),
    url: z.url(),
    state: z.enum(["OPEN", "CLOSED", "MERGED"]),
    isDraft: z.boolean(),
    isCrossRepository: z.boolean(),
    mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
    reviewDecision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]).nullable(),
    baseRefName: z.string(),
    headRefName: z.string(),
    headRefOid: z.string(),
    reviews: z.object({ pageInfo: previousPageSchema, nodes: z.array(reviewSchema) }),
    reviewThreads: z.object({ pageInfo: nextPageSchema, nodes: z.array(threadSchema) }),
    commits: z.object({ nodes: z.array(commitNodeSchema) })
});

const repositorySchema = z.object({ pullRequest: pullRequestSchema.nullable() });
const responseDataSchema = z.object({ repository: repositorySchema.nullable() });

const MERGEABLE = { MERGEABLE: "mergeable", CONFLICTING: "conflicting", UNKNOWN: "unknown" } as const;
const REVIEW_DECISION = { APPROVED: "approved", CHANGES_REQUESTED: "changes-requested", REVIEW_REQUIRED: "review-required" } as const;
const CHECKS_STATE = { SUCCESS: "success", PENDING: "pending", EXPECTED: "pending", FAILURE: "failure", ERROR: "failure" } as const;
/**
Results that do not fail a pull request's checks.
*/
const PASSING_RESULTS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const UNFINISHED_RESULTS = new Set(["PENDING", "EXPECTED"]);

function failingChecks(contexts: readonly z.infer<typeof checkContextSchema>[]): PullRequestCheck[] {
    return contexts
        .map((context) =>
            context.__typename === "CheckRun"
                ? { name: context.name, conclusion: context.conclusion, url: context.detailsUrl }
                : { name: context.context, conclusion: context.state, url: context.targetUrl }
        )
        .filter((check): check is PullRequestCheck => {
            // A run without a conclusion has not finished.
            return check.conclusion !== null && !PASSING_RESULTS.has(check.conclusion) && !UNFINISHED_RESULTS.has(check.conclusion);
        });
}

function pullRequestState(pullRequest: z.infer<typeof pullRequestSchema>): PullRequestState {
    const commit = pullRequest.commits.nodes[0]?.commit;
    if (commit?.oid !== pullRequest.headRefOid) {
        throw new PullRequestError("unavailable", "GitHub reported a head that is not the pull request's last commit; read it again.");
    }
    const rollup = commit.statusCheckRollup;
    const comment = ({ body, viewerDidAuthor }: z.infer<typeof commentSchema>) => ({ body, isOwn: viewerDidAuthor });
    return {
        number: pullRequest.number,
        url: pullRequest.url,
        isOpen: pullRequest.state === "OPEN",
        isDraft: pullRequest.isDraft,
        isFromFork: pullRequest.isCrossRepository,
        baseBranch: pullRequest.baseRefName,
        headBranch: pullRequest.headRefName,
        headSha: pullRequest.headRefOid,
        headCommittedAt: commit.committedDate,
        mergeable: MERGEABLE[pullRequest.mergeable],
        reviewDecision: pullRequest.reviewDecision && REVIEW_DECISION[pullRequest.reviewDecision],
        reviews: pullRequest.reviews.nodes.map((review) => ({ ...comment(review), commit: review.commit?.oid ?? null })),
        threads: pullRequest.reviewThreads.nodes.map(({ opening, comments, ...thread }) => {
            const [first] = opening.nodes;
            const last = comments.nodes.at(-1);
            return { ...thread, firstComment: first ? comment(first) : null, lastComment: last ? comment(last) : null };
        }),
        checks: { state: rollup ? CHECKS_STATE[rollup.state] : "none", failing: failingChecks(rollup?.contexts.nodes ?? []) },
        isComplete:
            !pullRequest.reviews.pageInfo.hasPreviousPage && !pullRequest.reviewThreads.pageInfo.hasNextPage && !rollup?.contexts.pageInfo.hasNextPage
    };
}

export interface PullRequestCoordinates {
    readonly owner: string;
    readonly repository: string;
    readonly number: number;
}

export async function readPullRequestState(
    { owner, repository, number }: PullRequestCoordinates,
    options: GithubRequestOptions
): Promise<PullRequestState> {
    const data = await queryGithub(PULL_REQUEST_QUERY, { owner, name: repository, number }, options);
    if (data === null) throw missingPullRequest({ owner, repository, number });
    const parsed = responseDataSchema.safeParse(data);
    if (!parsed.success) throw new PullRequestError("unavailable", "GitHub returned a pull request in an unexpected shape.");
    const pullRequest = parsed.data.repository?.pullRequest;
    if (!pullRequest) throw missingPullRequest({ owner, repository, number });
    return pullRequestState(pullRequest);
}

function missingPullRequest({ owner, repository, number }: PullRequestCoordinates): PullRequestError {
    return new PullRequestError("not_found", `${owner}/${repository} has no pull request ${number} this token can read.`);
}
