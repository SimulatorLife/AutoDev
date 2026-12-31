/**
The changes AutoDev makes to a pull request it delivers work through: open it,
review it, answer a review thread and merge it.

Each one is checked against the pull request's current state first, so a review
is never recorded for a commit nobody looked at, and nothing is merged that the
merge gate does not allow.
*/
import {
    evaluateMergeGate,
    formatAddressedReply,
    formatReviewVerdict,
    isDeliveryBranch,
    nextReviewRound,
    type PullRequestState,
    type ReviewVerdict
} from "@simulatorlife/autodev-core";
import { z } from "zod";

import { type GithubRequestOptions, PullRequestError, queryGithub, requestGithub } from "./github-request.ts";
import { readPullRequestState } from "./pull-request-state.ts";

/**
The repository work is delivered to, and the branch it is merged into.
*/
export interface DeliveryTarget extends GithubRequestOptions {
    readonly owner: string;
    readonly repository: string;
    readonly baseBranch: string;
}

const openedSchema = z.object({ number: z.int(), html_url: z.url() });
const mergedSchema = z.object({ sha: z.string(), merged: z.literal(true) });

const repositoryPath = ({ owner, repository }: DeliveryTarget): string => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;

function parseAnswer<T>(schema: z.ZodType<T>, answer: unknown): T {
    const parsed = schema.safeParse(answer);
    if (!parsed.success) {
        throw new PullRequestError("unavailable", "GitHub accepted the change but answered in an unexpected shape; read the pull request.");
    }
    return parsed.data;
}

const refused = (message: string): PullRequestError => new PullRequestError("refused", message);

/**
The pull request, when it is an open one AutoDev delivers from this repository.
*/
async function readDelivery(target: DeliveryTarget, number: number): Promise<PullRequestState> {
    const state = await readPullRequestState({ ...target, number }, target);
    if (!state.isOpen) throw refused(`Pull request ${number} is not open.`);
    if (state.isFromFork || !isDeliveryBranch(state.headBranch)) throw refused(`Pull request ${number} was not opened from an autodev/ branch here.`);
    return state;
}

function assertHead(state: PullRequestState, head: string): void {
    if (state.headSha !== head) throw refused(`The pull request has moved to ${state.headSha}; look at that commit first.`);
}

export interface OpenedPullRequest {
    readonly number: number;
    readonly url: string;
    /**
    False when the branch already had an open pull request, which is returned.
    */
    readonly isNew: boolean;
}

export async function openPullRequest(
    target: DeliveryTarget,
    { branch, title, body }: { readonly branch: string; readonly title: string; readonly body: string }
): Promise<OpenedPullRequest> {
    if (!isDeliveryBranch(branch)) throw refused("A pull request is opened from an autodev/<name> branch.");
    const path = `${repositoryPath(target)}/pulls`;
    const query = new URLSearchParams({ head: `${target.owner}:${branch}`, base: target.baseBranch, state: "open" });
    const [existing] = parseAnswer(z.array(openedSchema), await requestGithub({ method: "GET", path: `${path}?${query}` }, target));
    if (existing) return { number: existing.number, url: existing.html_url, isNew: false };
    const request = { method: "POST", path, body: { title, body, head: branch, base: target.baseBranch } } as const;
    const opened = parseAnswer(openedSchema, await requestGithub(request, target));
    return { number: opened.number, url: opened.html_url, isNew: true };
}

interface ReviewComment {
    readonly path: string;
    readonly line: number;
    readonly body: string;
}

export interface PullRequestReviewInput {
    readonly number: number;
    readonly head: string;
    readonly verdict: ReviewVerdict;
    readonly summary: string;
    readonly comments: readonly ReviewComment[];
}

export async function reviewPullRequest(
    target: DeliveryTarget,
    { number, head, verdict, summary, comments }: PullRequestReviewInput
): Promise<{ readonly round: number }> {
    const state = await readDelivery(target, number);
    assertHead(state, head);
    const round = nextReviewRound(state);
    await requestGithub(
        {
            method: "POST",
            path: `${repositoryPath(target)}/pulls/${number}/reviews`,
            body: {
                commit_id: head,
                event: "COMMENT",
                body: `${formatReviewVerdict({ verdict, head, round })}\n${summary}`,
                comments: comments.map((comment) => ({ ...comment, side: "RIGHT" }))
            }
        },
        target
    );
    return { round };
}

const REPLY_MUTATION = `
mutation AnswerReviewThread($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { id } }
}`;

export async function answerReviewThread(
    target: DeliveryTarget,
    { number, thread, body }: { readonly number: number; readonly thread: string; readonly body: string }
): Promise<void> {
    const state = await readDelivery(target, number);
    // A thread id names a thread anywhere on GitHub, so it must be one of this pull request's.
    if (state.threads.every(({ id }) => id !== thread)) throw refused(`Pull request ${number} has no such review thread.`);
    const answer = await queryGithub(REPLY_MUTATION, { thread, body: `${formatAddressedReply(state.headSha)}\n${body}` }, target);
    if (answer === null) throw new PullRequestError("not_found", "GitHub no longer has this review thread.");
}

export interface MergedPullRequest {
    readonly mergeCommit: string;
    /**
    False when the branch has moved, is protected or already gone, or when
    GitHub did not confirm the deletion.
    */
    readonly isBranchDeleted: boolean;
}

const REPOSITORY_ID_QUERY = `
query DeliveryRepository($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { id }
}`;
const repositoryIdSchema = z.object({ repository: z.object({ id: z.string() }) });

/**
GitHub changes the ref only while it still points at `$head`. The REST endpoint
deletes whatever the name points at by then.
*/
const DELETE_BRANCH_MUTATION = `
mutation DeleteDeliveryBranch($repository: ID!, $branch: GitRefname!, $head: GitObjectID!) {
  updateRefs(input: { repositoryId: $repository, refUpdates: [{ name: $branch, beforeOid: $head, afterOid: "${"0".repeat(40)}" }] }) {
    clientMutationId
  }
}`;
// GitHub answers `updateRefs: null` when it changed no ref.
const deletedBranchSchema = z.object({ updateRefs: z.object({ clientMutationId: z.string().nullable() }) });

/**
Delete a merged branch, unless someone has pushed to it since. The work is
merged by then, so a branch that stays is reported rather than failing the
merge.
*/
async function isMergedBranchDeleted(target: DeliveryTarget, branch: string, head: string): Promise<boolean> {
    try {
        const found = await queryGithub(REPOSITORY_ID_QUERY, { owner: target.owner, name: target.repository }, target);
        const { repository } = parseAnswer(repositoryIdSchema, found);
        const answer = await queryGithub(DELETE_BRANCH_MUTATION, { repository: repository.id, branch: `refs/heads/${branch}`, head }, target);
        return deletedBranchSchema.safeParse(answer).success;
    } catch {
        return false;
    }
}

/**
Squash the reviewed head into the base branch and delete its branch. GitHub is
told the head as well, so a push between the check and the merge stops it.
*/
export async function mergePullRequest(
    target: DeliveryTarget,
    { number, head, now = Date.now() }: { readonly number: number; readonly head: string; readonly now?: number }
): Promise<MergedPullRequest> {
    const state = await readDelivery(target, number);
    assertHead(state, head);
    const gate = evaluateMergeGate(state, { baseBranch: target.baseBranch, now });
    if (gate.decision !== "merge") throw refused(`The pull request may not be merged yet: ${gate.reasons.join("; ")}.`);
    const path = repositoryPath(target);
    const request = { method: "PUT", path: `${path}/pulls/${number}/merge`, body: { sha: head, merge_method: "squash" } } as const;
    const { sha } = parseAnswer(mergedSchema, await requestGithub(request, target));
    const isBranchDeleted = await isMergedBranchDeleted(target, state.headBranch, head);
    return { mergeCommit: sha, isBranchDeleted };
}
