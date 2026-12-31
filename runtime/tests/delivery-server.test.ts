import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { compareStrings, formatAddressedReply, formatReviewVerdict } from "@simulatorlife/autodev-core";
import { ConfigRepository } from "@simulatorlife/autodev-data";

import { openPullRequest } from "../src/delivery/pull-request-changes.ts";
import { createDeliveryServer } from "../src/mcp/delivery-server.ts";
import { resolveMcpCommand } from "../src/mcp/launcher.ts";

const HEAD = "a".repeat(40);
const OLD_HEAD = "b".repeat(40);
const TOKEN = "fixture-github-token";
const PULL_REQUEST_URL = "https://github.com/fixture/project/pull/7";

interface FixtureReview {
    readonly body: string;
    readonly viewerDidAuthor: boolean;
    readonly commit: { readonly oid: string };
}

interface FixtureThread {
    readonly id: string;
    readonly replies: { readonly body: string; readonly viewerDidAuthor: boolean }[];
}

/**
Just enough of GitHub to hold one pull request and what AutoDev does to it.
*/
class FixtureGithub {
    readonly changes: string[] = [];
    readonly reviews: FixtureReview[] = [];
    readonly threads: FixtureThread[] = [];
    state = "OPEN";
    branch = "autodev/fix-login";
    checks = "SUCCESS";
    isOpened = false;
    /**
    What the branch points at. Null once it is deleted.
    */
    branchHead: string | null = HEAD;
    /**
    What happens to the branch between the merge and its deletion.
    */
    afterMerge: string | null = HEAD;
    /**
    What GitHub answers a branch deletion with, in place of deleting it.
    */
    deletionAnswer: Record<string, unknown> | null = null;
    /**
    The kind of GraphQL document GitHub fails to answer.
    */
    failure: "query" | "mutation" | null = null;

    readonly fetch: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        assert.equal(url.origin, "https://api.github.com");
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${TOKEN}`);
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (url.pathname === "/graphql") return this.graphql(body);
        assert.ok(url.pathname.startsWith("/repos/fixture/project/"), url.pathname);
        if (init?.method === "GET") return Response.json(this.isOpened ? [{ number: 7, html_url: PULL_REQUEST_URL }] : []);
        return this.change(init?.method ?? "", url.pathname, body);
    };

    private pullRequest() {
        const comments = (thread: FixtureThread) => [{ body: "Null is not handled.", viewerDidAuthor: true }, ...thread.replies];
        return {
            number: 7,
            url: PULL_REQUEST_URL,
            state: this.state,
            isDraft: false,
            isCrossRepository: false,
            mergeable: "MERGEABLE",
            reviewDecision: null,
            baseRefName: "main",
            headRefName: this.branch,
            headRefOid: HEAD,
            reviews: { pageInfo: { hasPreviousPage: false }, nodes: this.reviews },
            reviewThreads: {
                pageInfo: { hasNextPage: false },
                nodes: this.threads.map((thread) => ({
                    id: thread.id,
                    path: "src/login.ts",
                    line: 3,
                    isResolved: false,
                    opening: { nodes: comments(thread).slice(0, 1) },
                    comments: { nodes: comments(thread).slice(-1) }
                }))
            },
            commits: { nodes: [{ commit: { oid: HEAD, committedDate: "2026-12-31T00:00:00Z", statusCheckRollup: this.rollup() } }] }
        };
    }

    private rollup() {
        return { state: this.checks, contexts: { pageInfo: { hasNextPage: false }, nodes: [] } };
    }

    private graphql(body: { readonly query: string; readonly variables: Record<string, string> }): Response {
        if (this.failure && body.query.trimStart().startsWith(this.failure)) return new Response("bad gateway", { status: 502 });
        if (body.query.includes("query DeliveryRepository")) return Response.json({ data: { repository: { id: "R_fixture" } } });
        if (body.query.includes("updateRefs")) return this.deleteBranch(body.variables);
        if (!body.query.includes("mutation")) return Response.json({ data: { repository: { pullRequest: this.pullRequest() } } });
        const reply = { body: body.variables.body ?? "", viewerDidAuthor: true };
        this.threads.find((thread) => thread.id === body.variables.thread)?.replies.push(reply);
        this.changes.push("reply");
        return Response.json({ data: { addPullRequestReviewThreadReply: { comment: { id: "reply" } } } });
    }

    private deleteBranch({ repository, branch, head }: Record<string, string>): Response {
        assert.deepEqual([repository, branch], ["R_fixture", `refs/heads/${this.branch}`]);
        if (this.deletionAnswer) return Response.json({ data: this.deletionAnswer });
        if (this.branchHead !== head) return Response.json({ data: { updateRefs: null }, errors: [{ type: "UNPROCESSABLE" }] });
        this.branchHead = null;
        this.changes.push("delete branch");
        return Response.json({ data: { updateRefs: { clientMutationId: null } } });
    }

    private change(method: string, pathname: string, body: Record<string, unknown>): Response {
        this.changes.push(`${method} ${pathname}`);
        if (pathname.endsWith("/reviews")) {
            this.reviews.push({ body: String(body.body), viewerDidAuthor: true, commit: { oid: String(body.commit_id) } });
            for (const _ of body.comments as unknown[]) this.threads.push({ id: `thread-${this.threads.length + 1}`, replies: [] });
            return Response.json({ id: 1 });
        }
        if (pathname.endsWith("/merge")) {
            assert.deepEqual(body, { sha: HEAD, merge_method: "squash" });
            this.state = "MERGED";
            this.branchHead = this.afterMerge;
            return Response.json({ sha: "c".repeat(40), merged: true });
        }
        this.isOpened = true;
        return Response.json({ number: 7, html_url: PULL_REQUEST_URL }, { status: 201 });
    }
}

async function connect(t: TestContext, { catalogIn = "host" }: { catalogIn?: "host" | "checkout" } = {}) {
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-delivery-"));
    const root = realpathSync(temporary.path);
    const checkout = path.join(root, "checkout");
    mkdirSync(checkout);
    mkdirSync(path.join(root, "host"));
    const catalogPath = path.join(root, catalogIn, "workspaces.json");
    const writeCatalog = (fields: Record<string, unknown>) => {
        const base = { id: "fixture/project", localPath: checkout, baseBranch: "main", enabled: true, agentRoles: null, delivery: "github-pr" };
        writeFileSync(catalogPath, JSON.stringify({ schema: "autodev-workspaces-v1", workspaces: [{ ...base, ...fields }] }));
    };
    writeCatalog({});
    const environment = {
        HOME: root,
        AUTODEV_HOME: path.join(root, "host"),
        AUTODEV_WORKSPACES_FILE: catalogPath,
        AUTODEV_CONSUMER_CONFIG_FILE: path.join(root, "host", "consumer.json"),
        AUTODEV_GITHUB_TOKEN: TOKEN
    };
    const github = new FixtureGithub();
    const configRepository = new ConfigRepository(root, { environment, home: root });
    const server = createDeliveryServer({ workspace: checkout, configRepository, environment, fetchFn: github.fetch });
    const client = new Client({ name: "delivery-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    t.after(async () => {
        await client.close();
        await server.close();
        temporary.remove();
    });
    const call = async (name: string, arguments_: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: arguments_ });
        const [content] = result.content as { readonly text: string }[];
        const isError = result.isError === true;
        return { isError, text: content?.text ?? "", value: isError ? undefined : JSON.parse(content?.text ?? "null") };
    };
    return { call, github, writeCatalog };
}

const REVIEW = { number: 7, head: HEAD, summary: "Read the whole diff.", comments: [] } as const;
const APPROVE = { ...REVIEW, verdict: "approve" } as const;

test("work goes from an open pull request through review and an answer to a merge", async (t) => {
    const { call, github } = await connect(t);
    const request = { branch: "autodev/fix-login", title: "Fix login", body: "Handles null." };
    assert.deepEqual((await call("open_pull_request", request)).value, { number: 7, url: PULL_REQUEST_URL, isNew: true });
    assert.equal((await call("open_pull_request", request)).value.isNew, false, "a repeated call opens no second pull request");

    const comments = [{ path: "src/login.ts", line: 3, body: "Null is not handled." }];
    assert.deepEqual((await call("review_pull_request", { ...REVIEW, verdict: "request-changes", comments })).value, { round: 1 });
    const early = await call("merge_pull_request", { number: 7, head: HEAD });
    assert.equal(early.isError, true);
    assert.match(early.text, /requested changes; 1 review thread is neither/u);

    const { open_threads: open } = (await call("get_pull_request", { number: 7 })).value;
    assert.deepEqual(open.length, 1);
    assert.equal(open[0].comment.body, "Null is not handled.");
    await call("answer_review_thread", { number: 7, thread: open[0].id, body: "Handled in src/login.ts:3." });
    await call("review_pull_request", APPROVE);

    const ready = (await call("get_pull_request", { number: 7 })).value;
    assert.deepEqual([ready.decision, ready.verdict, ready.open_threads], ["merge", "approve", []]);
    assert.deepEqual((await call("merge_pull_request", { number: 7, head: HEAD })).value, { mergeCommit: "c".repeat(40), isBranchDeleted: true });
    assert.deepEqual(github.changes, [
        "POST /repos/fixture/project/pulls",
        "POST /repos/fixture/project/pulls/7/reviews",
        "reply",
        "POST /repos/fixture/project/pulls/7/reviews",
        "PUT /repos/fixture/project/pulls/7/merge",
        "delete branch"
    ]);
    assert.equal(github.reviews.at(-1)?.body, `${formatReviewVerdict({ verdict: "approve", head: HEAD, round: 1 })}\nRead the whole diff.`);
    assert.equal(github.threads[0]?.replies[0]?.body, `${formatAddressedReply(HEAD)}\nHandled in src/login.ts:3.`);
});

test("a change that does not fit the pull request is refused before GitHub is changed", async (t) => {
    const { call, github } = await connect(t);
    github.reviews.push({ body: formatReviewVerdict({ verdict: "approve", head: HEAD, round: 1 }), viewerDidAuthor: true, commit: { oid: HEAD } });
    const refusals: readonly (readonly [string, Record<string, unknown>, RegExp])[] = [
        ["open_pull_request", { branch: "main", title: "x", body: "x" }, /autodev\/<name>/u],
        ["review_pull_request", { ...APPROVE, head: OLD_HEAD }, /has moved to a{40}/u],
        ["merge_pull_request", { number: 7, head: OLD_HEAD }, /has moved/u],
        ["answer_review_thread", { number: 7, thread: "someone-elses", body: "x" }, /no such review thread/u]
    ];
    for (const [tool, input, message] of refusals) {
        const result = await call(tool, input);
        assert.equal(result.isError, true, tool);
        assert.match(result.text, message);
    }
    github.checks = "FAILURE";
    assert.match((await call("merge_pull_request", { number: 7, head: HEAD })).text, /checks failed/u);
    github.checks = "SUCCESS";
    github.branch = "feature/login";
    assert.match((await call("merge_pull_request", { number: 7, head: HEAD })).text, /not opened from an autodev/u);
    github.branch = "autodev/fix-login";
    github.state = "CLOSED";
    assert.match((await call("review_pull_request", APPROVE)).text, /not open/u);
    assert.deepEqual(github.changes, []);
});

test("only a checkout the host sets to pull requests can use the tools, and the setting applies at once", async (t) => {
    const { call, writeCatalog } = await connect(t);
    assert.equal((await call("get_pull_request", { number: 7 })).isError, false);
    const delivery = { delivery: "github-pr", repository: "fixture/project", base_branch: "main" };
    assert.deepEqual((await call("get_delivery", {})).value, delivery);
    writeCatalog({ enabled: false });
    assert.deepEqual(Object.keys((await call("get_delivery", {})).value), [...Object.keys(delivery), "unavailable"]);
    writeCatalog({ delivery: "local" });
    assert.deepEqual((await call("get_delivery", {})).value, { delivery: "local" });
    for (const fields of [{ delivery: "local" }, { enabled: false }, { localPath: "/somewhere/else" }]) {
        writeCatalog(fields);
        const result = await call("get_pull_request", { number: 7 });
        assert.equal(result.isError, true);
        assert.match(result.text, /does not deliver through pull requests/u);
    }

    const self = await connect(t, { catalogIn: "checkout" });
    assert.match((await self.call("get_pull_request", { number: 7 })).text, /does not deliver/u, "a checkout cannot grant itself a repository");
});

test("a change GitHub refuses reports GitHub's own reason, and a lost answer is not called a failure", async () => {
    const target = { owner: "fixture", repository: "project", baseBranch: "main", token: TOKEN };
    const change = { branch: "autodev/fix-login", title: "Fix login", body: "Handles null." };
    const refusing: typeof fetch = async (_input, init) =>
        init?.method === "GET"
            ? Response.json([])
            : Response.json(
                  { message: "Validation Failed", errors: [{ message: "No commits between main and autodev/fix-login" }] },
                  { status: 422 }
              );
    await assert.rejects(openPullRequest({ ...target, fetchFn: refusing }, change), {
        reason: "refused",
        message: "GitHub refused the change: Validation Failed; No commits between main and autodev/fix-login"
    });
    const failing: typeof fetch = async (_input, init) => {
        if (init?.method === "GET") return Response.json([]);
        throw new Error(TOKEN);
    };
    await assert.rejects(openPullRequest({ ...target, fetchFn: failing }, change), {
        reason: "unavailable",
        message: "GitHub could not be reached. The change may have been made; read the pull request before trying again."
    });
});

test("a merged branch that moved, or is already gone, is left as it is", async (t) => {
    for (const afterMerge of [OLD_HEAD, null]) {
        const { call, github } = await connect(t);
        github.afterMerge = afterMerge;
        await call("review_pull_request", APPROVE);
        const merged = await call("merge_pull_request", { number: 7, head: HEAD });
        assert.deepEqual(merged.value, { mergeCommit: "c".repeat(40), isBranchDeleted: false });
        assert.equal(github.branchHead, afterMerge, "work pushed after the merge survives");
    }
});

test("a merged branch is reported deleted only when GitHub's answer says so", async (t) => {
    for (const answer of [{ updateRefs: null }, {}, { updateRefs: {} }, { updateRefs: { clientMutationId: 1 } }]) {
        const { call, github } = await connect(t);
        github.deletionAnswer = answer;
        await call("review_pull_request", APPROVE);
        const merged = await call("merge_pull_request", { number: 7, head: HEAD });
        assert.deepEqual(merged.value, { mergeCommit: "c".repeat(40), isBranchDeleted: false }, JSON.stringify(answer));
    }
});

test("only a lost answer to a change says that the change may have been made", async (t) => {
    const { call, github } = await connect(t);
    github.threads.push({ id: "thread-1", replies: [] });
    const reply = { number: 7, thread: "thread-1", body: "Handled." };
    github.failure = "mutation";
    const lost = await call("answer_review_thread", reply);
    assert.equal(lost.isError, true);
    assert.equal(lost.text, "GitHub answered HTTP 502. The change may have been made; read the pull request before trying again.");
    github.failure = "query";
    assert.equal((await call("get_pull_request", { number: 7 })).text, "GitHub answered HTTP 502.");
});

test("the launcher starts the server for the workspace it runs in", async (t) => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-delivery-launch-"));
    const command = resolveMcpCommand("delivery");
    const transport = new StdioClientTransport({
        command: command.binary,
        args: command.args,
        cwd: temporary.path,
        env: { HOME: temporary.path, PATH: process.env.PATH ?? "", AUTODEV_WORKSPACES_FILE: path.join(temporary.path, "absent.json") }
    });
    const client = new Client({ name: "delivery-launch-test", version: "1" });
    t.after(() => client.close());
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).toSorted(compareStrings), [
        "answer_review_thread",
        "get_delivery",
        "get_pull_request",
        "merge_pull_request",
        "open_pull_request",
        "review_pull_request"
    ]);
    const refused = await client.callTool({ name: "get_pull_request", arguments: { number: 7 } });
    assert.equal(refused.isError, true);
});
