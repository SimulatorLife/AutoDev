import assert from "node:assert/strict";
import test from "node:test";

import { type PullRequestError, queryGithub, requestGithub } from "../src/delivery/github-request.ts";

const TOKEN = "fixture-github-token";

const respond =
    (body: unknown, status = 200): typeof fetch =>
    async () =>
        Response.json(body, { status });

async function rejects(promise: Promise<unknown>, reason: PullRequestError["reason"], message: string | RegExp): Promise<void> {
    await assert.rejects(promise, (error: PullRequestError) => {
        assert.equal(error.reason, reason);
        assert.ok(error.message.includes(TOKEN) === false, error.message);
        if (typeof message === "string") assert.equal(error.message, message);
        else assert.match(error.message, message);
        return true;
    });
}

test("a GET request carries the token, accept header and an unredirected timeout, and returns the parsed body", async () => {
    const requests: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
    const result = await requestGithub(
        { method: "GET", path: "/repos/fixture/project/pulls" },
        {
            token: TOKEN,
            fetchFn: async (input, init) => {
                requests.push({ url: String(input), init });
                return Response.json([{ number: 7 }]);
            }
        }
    );
    assert.deepEqual(result, [{ number: 7 }]);
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request?.url, "https://api.github.com/repos/fixture/project/pulls");
    assert.equal(request?.init?.redirect, "error");
    const headers = new Headers(request?.init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
    assert.equal(headers.get("accept"), "application/vnd.github+json");
});

test("a rejected token is typed as unauthorized and never repeats it", async () => {
    await rejects(
        requestGithub({ method: "GET", path: "/repos/fixture/project" }, { token: TOKEN, fetchFn: respond({ message: TOKEN }, 401) }),
        "unauthorized",
        "GitHub refused the configured token (HTTP 401)."
    );
    await rejects(
        requestGithub({ method: "POST", path: "/repos/fixture/project/pulls", body: {} }, { token: TOKEN, fetchFn: respond({ message: TOKEN }, 403) }),
        "unauthorized",
        "GitHub refused the configured token (HTTP 403)."
    );
});

test("a missing repository, branch or pull request is typed as not_found", async () => {
    await rejects(
        requestGithub({ method: "GET", path: "/repos/fixture/missing" }, { token: TOKEN, fetchFn: respond({ message: TOKEN }, 404) }),
        "not_found",
        "GitHub has no such repository, branch or pull request for this token."
    );
});

test("a refused change reports GitHub's own message, joining string and object error entries", async () => {
    const body = { message: "Validation Failed", errors: ["No commits between main and head", { message: "Review already submitted" }] };
    for (const status of [405, 409, 422]) {
        await rejects(
            requestGithub({ method: "PUT", path: "/repos/fixture/project/pulls/7/merge", body: {} }, { token: TOKEN, fetchFn: respond(body, status) }),
            "refused",
            "GitHub refused the change: Validation Failed; No commits between main and head; Review already submitted"
        );
    }
});

test("a refused change with no usable detail falls back to a generic refusal", async () => {
    await rejects(
        requestGithub({ method: "POST", path: "/repos/fixture/project/pulls", body: {} }, { token: TOKEN, fetchFn: respond("not json shaped", 422) }),
        "refused",
        "GitHub refused the change."
    );
});

test("a refusal message longer than 500 characters is cut to that length", async () => {
    const body = { message: "Validation Failed", errors: [{ message: "x".repeat(600) }] };
    await assert.rejects(
        requestGithub({ method: "POST", path: "/repos/fixture/project/pulls", body: {} }, { token: TOKEN, fetchFn: respond(body, 422) }),
        (error: PullRequestError) => {
            assert.equal(error.message.length, 500);
            assert.ok(error.message.startsWith("GitHub refused the change: Validation Failed; xxx"));
            return true;
        }
    );
});

test("an unreadable answer to a read-only request carries no hint that a change may have happened", async () => {
    await rejects(
        requestGithub({ method: "GET", path: "/repos/fixture/project" }, { token: TOKEN, fetchFn: respond({}, 500) }),
        "unavailable",
        "GitHub answered HTTP 500."
    );
});

test("an unreadable answer to a change carries a hint to read the pull request before trying again", async () => {
    await rejects(
        requestGithub({ method: "POST", path: "/repos/fixture/project/pulls", body: {} }, { token: TOKEN, fetchFn: respond({}, 500) }),
        "unavailable",
        "GitHub answered HTTP 500. The change may have been made; read the pull request before trying again."
    );
    await rejects(
        requestGithub(
            { method: "POST", path: "/repos/fixture/project/pulls", body: {}, isReadOnly: true },
            { token: TOKEN, fetchFn: respond({}, 500) }
        ),
        "unavailable",
        "GitHub answered HTTP 500."
    );
});

test("a network failure is reported as unavailable without the underlying error", async () => {
    await rejects(
        requestGithub(
            { method: "GET", path: "/repos/fixture/project" },
            {
                token: TOKEN,
                fetchFn: () => Promise.reject(new Error(TOKEN))
            }
        ),
        "unavailable",
        "GitHub could not be reached."
    );
});

const graphql =
    (body: unknown, status = 200): typeof fetch =>
    async () =>
        Response.json(body, { status });

test("a query returns its data when GitHub reports no errors", async () => {
    const data = await queryGithub("query X { viewer { login } }", {}, { token: TOKEN, fetchFn: graphql({ data: { viewer: { login: "bot" } } }) });
    assert.deepEqual(data, { viewer: { login: "bot" } });
});

test("a query with no data and no errors returns null", async () => {
    const data = await queryGithub("query X { viewer { login } }", {}, { token: TOKEN, fetchFn: graphql({}) });
    assert.equal(data, null);
});

test("a query answers null when GitHub only reports what it names is not there", async () => {
    const data = await queryGithub(
        "query X { repository(owner: $owner, name: $name) { id } }",
        { owner: "fixture", name: "missing" },
        { token: TOKEN, fetchFn: graphql({ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }) }
    );
    assert.equal(data, null);
});

test("a query forbidden by the token is typed as unauthorized", async () => {
    await rejects(
        queryGithub("query X { viewer { login } }", {}, { token: TOKEN, fetchFn: graphql({ data: null, errors: [{ type: "FORBIDDEN", message: TOKEN }] }) }),
        "unauthorized",
        "The configured GitHub token may not do this."
    );
});

test("a query error that is neither NOT_FOUND nor FORBIDDEN is reported as unavailable", async () => {
    await rejects(
        queryGithub("query X { viewer { login } }", {}, { token: TOKEN, fetchFn: graphql({ data: null, errors: [{ type: "INTERNAL", message: TOKEN }] }) }),
        "unavailable",
        "GitHub could not answer the query."
    );
});

test("a read query's failure carries no hint, but a mutation's does", async () => {
    await rejects(
        queryGithub("query X { viewer { login } }", {}, { token: TOKEN, fetchFn: graphql({}, 500) }),
        "unavailable",
        "GitHub answered HTTP 500."
    );
    await rejects(
        queryGithub("mutation X { addComment(input: {}) { clientMutationId } }", {}, { token: TOKEN, fetchFn: graphql({}, 500) }),
        "unavailable",
        "GitHub answered HTTP 500. The change may have been made; read the pull request before trying again."
    );
});

test("a query answered in an unexpected shape is reported as unavailable", async () => {
    await rejects(
        queryGithub("query X { viewer { login } }", {}, { token: TOKEN, fetchFn: graphql({ errors: "not-an-array" }) }),
        "unavailable",
        "GitHub answered in an unexpected shape."
    );
});
