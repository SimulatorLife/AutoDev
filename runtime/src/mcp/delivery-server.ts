/**
The `delivery` MCP server: how AutoDev's roles deliver finished work through a
GitHub pull request.

It serves one workspace, and only when the host's catalogue says that this
exact checkout delivers through pull requests. The repository, the base branch
and the token come from the host's configuration, never from the caller, so a
role can only act on its own workspace's `autodev/` pull requests.
*/
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
    currentVerdict,
    isGithubWorkspace,
    isThreadSettled,
    type PullRequestComment,
    type PullRequestThread,
    workspaceDelivery
} from "@simulatorlife/autodev-core";
import { type ConfigRepository, loadEffectiveConsumerConfig } from "@simulatorlife/autodev-data";
import { z } from "zod";

import { PullRequestError } from "../delivery/github-request.ts";
import { answerReviewThread, type DeliveryTarget, mergePullRequest, openPullRequest, reviewPullRequest } from "../delivery/pull-request-changes.ts";
import { readPullRequestGate } from "../delivery/pull-request-gate.ts";
import { readPullRequestState } from "../delivery/pull-request-state.ts";
import { errorMessage } from "../shared/error-message.ts";
import { readGithubToken } from "../shared/github-token.ts";
import { findHostWorkspace, resolveHostConfigPath } from "../shared/host-workspace.ts";

/**
The longest one call may wait for checks. The gateway ends a tool call after a
minute, so a longer wait is several calls.
*/
const MAX_WAIT_SECONDS = 45;
const MAX_TITLE_LENGTH = 200;
const MAX_BODY_LENGTH = 20_000;
const MAX_COMMENT_LENGTH = 4000;
const MAX_REVIEW_COMMENTS = 50;

const number = z.number().int().positive().describe("Pull request number.");
const head = z
    .string()
    .regex(/^[0-9a-f]{40}$/u)
    .describe("The full commit id you looked at. It must still be the pull request's head.");
const text = (maximum: number, description: string) => z.string().trim().min(1).max(maximum).describe(description);

const reviewCommentSchema = z.object({
    path: z.string().min(1).max(1024).describe("Workspace-relative file path."),
    line: z.number().int().positive().describe("A line of the new version of the file that the diff contains."),
    body: text(MAX_COMMENT_LENGTH, "What is wrong and what would fix it.")
});

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

export interface DeliveryServerOptions {
    /**
    The physical path of the admitted workspace.
    */
    readonly workspace: string;
    readonly configRepository: ConfigRepository;
    readonly environment: NodeJS.ProcessEnv;
    readonly fetchFn?: typeof fetch;
}

/**
Where this workspace delivers. It is read again for each call, so changing the
setting takes effect at once.
*/
function resolveDeliveryTarget({ workspace, configRepository, environment, fetchFn }: DeliveryServerOptions): DeliveryTarget {
    const refuse = (message: string) => new PullRequestError("refused", message);
    const entry = findHostWorkspace(workspace, configRepository);
    if (!entry?.enabled || !isGithubWorkspace(entry) || workspaceDelivery(entry) !== "github-pr") {
        throw refuse("This workspace does not deliver through pull requests; commit finished work to its base branch.");
    }
    const [owner, repository] = entry.id.split("/", 2);
    // The secret's name comes from the host's own file only: a workspace that
    // could name it could have another secret sent to GitHub.
    const consumerPath = resolveHostConfigPath(configRepository.consumerConfigPath(), workspace);
    if (!owner || !repository || !consumerPath) throw refuse("This workspace's host configuration cannot be used.");
    const token = readGithubToken(loadEffectiveConsumerConfig({ configPath: consumerPath }).github.tokenSecretName, environment);
    if (!token) throw new PullRequestError("unauthorized", "No GitHub token is configured for this Runtime, so pull requests cannot be used.");
    return { owner, repository, baseBranch: entry.baseBranch, token, ...(fetchFn && { fetchFn }) };
}

/**
How finished work leaves this workspace, and what stops it when pull requests
are asked for but cannot be used.
*/
function describeDelivery(options: DeliveryServerOptions) {
    const entry = findHostWorkspace(options.workspace, options.configRepository);
    if (!entry || workspaceDelivery(entry) === "local") return { delivery: "local" };
    const settings = { delivery: "github-pr", repository: entry.id, base_branch: entry.baseBranch };
    try {
        resolveDeliveryTarget(options);
        return settings;
    } catch (error) {
        return { ...settings, unavailable: errorMessage(error) };
    }
}

const excerpt = (comment: PullRequestComment | null) => comment && { body: comment.body.slice(0, MAX_COMMENT_LENGTH), by_autodev: comment.isOwn };

function openThread({ id, path, line, firstComment, lastComment }: PullRequestThread) {
    return { id, path, line, comment: excerpt(firstComment), last_reply: excerpt(lastComment) };
}

async function describePullRequest(target: DeliveryTarget, pullRequest: number, waitSeconds: number) {
    const gate = await readPullRequestGate(() => readPullRequestState({ ...target, number: pullRequest }, target), {
        baseBranch: target.baseBranch,
        waitMs: waitSeconds * 1000
    });
    const state = gate.pullRequest;
    return {
        number: state.number,
        url: state.url,
        branch: state.headBranch,
        base: state.baseBranch,
        head: state.headSha,
        decision: gate.decision,
        reasons: gate.reasons,
        verdict: currentVerdict(state),
        checks: state.checks.state,
        failing_checks: state.checks.failing,
        open_threads: state.threads.filter((thread) => !isThreadSettled(thread)).map((thread) => openThread(thread)),
        checks_still_running: gate.didTimeOut
    };
}

export function createDeliveryServer(options: DeliveryServerOptions): McpServer {
    const server = new McpServer({ name: "delivery", version: "1.0.0" });
    const answer = async (run: (target: DeliveryTarget) => Promise<unknown>): Promise<CallToolResult> => {
        try {
            return { content: [{ type: "text", text: JSON.stringify(await run(resolveDeliveryTarget(options))) }] };
        } catch (error) {
            if (error instanceof PullRequestError) return { content: [{ type: "text", text: error.message }], isError: true };
            throw error;
        }
    };

    server.registerTool(
        "get_delivery",
        {
            description:
                "How finished work leaves this workspace: local (commit to the base branch) or github-pr (a reviewed pull request). Ask before starting a change, because github-pr work starts on its own branch.",
            inputSchema: {},
            annotations: { ...READ, openWorldHint: false }
        },
        () => ({ content: [{ type: "text", text: JSON.stringify(describeDelivery(options)) }] })
    );
    server.registerTool(
        "get_pull_request",
        {
            description:
                "Whether a pull request may be merged (merge, wait or blocked) with every reason, its review verdict, unanswered review threads and failing checks. wait_seconds waits for running checks in this call.",
            inputSchema: {
                number,
                wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(0).describe("Wait up to this long for the checks to finish.")
            },
            annotations: READ
        },
        (input) => answer((target) => describePullRequest(target, input.number, input.wait_seconds))
    );
    server.registerTool(
        "open_pull_request",
        {
            description:
                "Open a pull request into the workspace's base branch from an autodev/<name> branch that git_push has published. Returns the branch's open pull request when it already has one.",
            inputSchema: {
                branch: z.string().min(1).max(128).describe("The published autodev/<name> branch."),
                title: text(MAX_TITLE_LENGTH, "One line that says what changes."),
                body: text(MAX_BODY_LENGTH, "What changes, why, and what was checked.")
            },
            annotations: WRITE
        },
        (input) => answer((target) => openPullRequest(target, input))
    );
    server.registerTool(
        "review_pull_request",
        {
            description:
                "Record your verdict on one commit of a pull request, with comments on the lines they are about. request-changes needs at least one comment or a summary that says what to change.",
            inputSchema: {
                number,
                head,
                verdict: z.enum(["approve", "request-changes"]),
                summary: text(MAX_BODY_LENGTH, "What you checked and what you concluded."),
                comments: z.array(reviewCommentSchema).max(MAX_REVIEW_COMMENTS).default([])
            },
            annotations: WRITE
        },
        (input) => answer((target) => reviewPullRequest(target, input))
    );
    server.registerTool(
        "answer_review_thread",
        {
            description:
                "Answer one review thread after its fix is pushed: what changed and where, or why nothing did. An answered thread no longer blocks the merge.",
            inputSchema: {
                number,
                thread: z.string().min(1).max(200).describe("The thread id from get_pull_request."),
                body: text(MAX_COMMENT_LENGTH, "What changed, with path:line, or why no change is needed.")
            },
            annotations: WRITE
        },
        (input) =>
            answer(async (target) => {
                await answerReviewThread(target, input);
                return { answered: true };
            })
    );
    server.registerTool(
        "merge_pull_request",
        {
            description:
                "Squash-merge one reviewed commit into the base branch and delete its branch if nobody has pushed to it since. Refused, with the reasons, unless get_pull_request says merge for exactly this commit.",
            inputSchema: { number, head },
            annotations: { ...WRITE, destructiveHint: true }
        },
        (input) => answer((target) => mergePullRequest(target, input))
    );
    return server;
}
