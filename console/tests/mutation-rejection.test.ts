import assert from "node:assert/strict";
import test from "node:test";

import { NextRequest } from "next/server.js";

import { handleControlFormMutation, parseEnabled, readStrictUrlEncodedFormBody } from "../src/lib/server/form-mutation.ts";
import { mutationFailure, redirectTo } from "../src/lib/server/mutation-rejection.ts";

/**
The Console's own answer to a mutation it turned away.

Every mutation route refused a submission the same way: a redirect back to
the page the change was made on, carrying the bounded notice that the
change did not land, and a log line naming the route that refused it. The
routes now share one owner for that answer, so these tests hold the owner
to the contract the routes used to keep separately: the status, the
location, and the refusal the log line records.
*/

/**
The stderr lines written while the callback runs.
*/
function captureStderr(run: () => void): string[] {
    const lines: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
        return true;
    }) as typeof process.stderr.write;
    try {
        run();
    } finally {
        process.stderr.write = original;
    }
    return lines;
}

test("a mutation redirect answers 303 with the location it was given", async () => {
    const response = redirectTo("/providers?control=failed");

    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "/providers?control=failed");
    assert.equal(await response.text(), "");
});

test("a refused mutation logs the route and redirects to the page it owns", async () => {
    const failed = mutationFailure("/api/providers/[provider]", "/providers");

    const lines = captureStderr(() => {
        const response = failed({ cause: "cross_origin" });
        assert.equal(response.status, 303);
        assert.equal(
            response.headers.get("location"),
            "/providers?control=failed",
            "the refusal must send the operator back with the notice attached"
        );
    });

    assert.equal(lines.length, 1, "the refusal must leave one record behind");
    const record = JSON.parse(lines[0] ?? "{}") as {
        readonly route?: string;
        readonly cause?: string;
    };
    assert.equal(record.route, "/api/providers/[provider]");
    assert.equal(record.cause, "cross_origin");
});

test("a refused mutation returns to the page the form came from", async () => {
    const failed = mutationFailure("/api/providers/[provider]", "/providers");

    const lines = captureStderr(() => {
        const response = failed({ cause: "invalid_fields" }, "/providers/claude");
        assert.equal(response.headers.get("location"), "/providers/claude?control=failed");
    });

    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /"cause":"invalid_fields"/u);
});

test("a toggle's enabled field is read as one of two answers or none", () => {
    assert.equal(parseEnabled("true"), true);
    assert.equal(parseEnabled("false"), false);
    assert.equal(parseEnabled(null), null);
    assert.equal(parseEnabled("TRUE"), null);
    assert.equal(parseEnabled("1"), null);
    assert.equal(parseEnabled(""), null);
});

function sameOriginFormRequest(url: string, body: URLSearchParams): NextRequest {
    return new NextRequest(url, {
        method: "POST",
        headers: {
            origin: "http://console.test",
            host: "console.test",
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded"
        },
        body
    });
}

test("handleControlFormMutation enforces same-origin, target, returnTo, and config gates before executing", async () => {
    let executed = 0;
    const run = (request: NextRequest, target: string) =>
        handleControlFormMutation(
            request,
            { target },
            {
                route: "/api/test/[target]",
                defaultReturnTo: "/providers",
                isReturnPath: (value): value is string => value === "/providers",
                resolveTarget: ({ target: value }) => (value === "bad" ? null : `test/${value}`),
                parseForm: (form) =>
                    form.get("flag") === "invalid_refusal"
                        ? { ok: false, refusal: "confirmation_missing" }
                        : form.get("flag") === "ok"
                          ? { ok: true, payload: { flag: true } }
                          : { ok: false },
                execute: async () => {
                    executed += 1;
                    return { kind: "ok", data: { converged: true } };
                }
            }
        );

    const crossOrigin = await run(new NextRequest("http://console.test/api/test/claude", { method: "POST" }), "claude");
    assert.equal(crossOrigin.status, 303);
    assert.equal(crossOrigin.headers.get("location"), "/providers?control=failed");

    const badTarget = await run(sameOriginFormRequest("http://console.test/api/test/bad", new URLSearchParams({ returnTo: "/providers" })), "bad");
    assert.equal(badTarget.headers.get("location"), "/providers?control=failed");

    const badReturn = await run(
        sameOriginFormRequest("http://console.test/api/test/claude", new URLSearchParams({ returnTo: "//evil.test", flag: "ok" })),
        "claude"
    );
    assert.equal(badReturn.headers.get("location"), "/providers?control=failed");

    const refusalField = await run(
        sameOriginFormRequest("http://console.test/api/test/claude", new URLSearchParams({ returnTo: "/providers", flag: "invalid_refusal" })),
        "claude"
    );
    assert.equal(refusalField.headers.get("location"), "/providers?control=failed&refusal=confirmation_missing");
    assert.equal(executed, 0);
});

test("handleControlFormMutation routes success, onSuccess overrides, and runtime refusals", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousBaseUrl = process.env.AUTODEV_CONTROL_API_BASE_URL;
    process.env.AUTODEV_CONTROL_API_TOKEN = "server-secret";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://runtime.test";
    try {
        const okResponse = await handleControlFormMutation(
            sameOriginFormRequest("http://console.test/api/test/ok", new URLSearchParams({ returnTo: "/providers" })),
            {},
            {
                route: "/api/test/ok",
                defaultReturnTo: "/providers",
                isReturnPath: (value): value is string => value === "/providers",
                resolveTarget: () => "test/ok",
                parseForm: () => ({ ok: true, payload: undefined }),
                execute: async () => ({ kind: "ok", data: { converged: false } }),
                onSuccess: (data, returnTo) => redirectTo(data.converged ? returnTo : `${returnTo}?control=failed&refusal=not_observed`)
            }
        );
        assert.equal(okResponse.status, 303);
        assert.equal(okResponse.headers.get("location"), "/providers?control=failed&refusal=not_observed");

        const refusedResponse = await handleControlFormMutation(
            sameOriginFormRequest("http://console.test/api/test/refused", new URLSearchParams({ returnTo: "/providers" })),
            {},
            {
                route: "/api/test/refused",
                defaultReturnTo: "/providers",
                isReturnPath: (value): value is string => value === "/providers",
                resolveTarget: () => "test/refused",
                parseForm: () => ({ ok: true, payload: undefined }),
                execute: async () => ({ kind: "http-error", status: 409, code: "conflict", message: "stale" }),
                refusalFor: (result) => (result.kind === "http-error" && result.status === 409 ? "conflicted" : undefined)
            }
        );
        assert.equal(refusedResponse.status, 303);
        assert.equal(refusedResponse.headers.get("location"), "/providers?control=failed&refusal=conflicted");
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousBaseUrl === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = previousBaseUrl;
    }
});

test("readStrictUrlEncodedFormBody accepts valid RFC 9110 UTF-8 Content-Type variants and rejects non-UTF-8 or spoofed headers", async () => {
    const acceptedHeaders = [
        "application/x-www-form-urlencoded",
        "application/x-www-form-urlencoded; charset=utf-8",
        "application/x-www-form-urlencoded;charset=utf-8",
        'Application/X-WWW-Form-UrlEncoded ;  charset="UTF-8"',
        'application/x-www-form-urlencoded; charset="utf-8";'
    ];
    for (const contentType of acceptedHeaders) {
        const parsed = await readStrictUrlEncodedFormBody(
            new NextRequest("http://console.test/api/test", {
                method: "POST",
                headers: { "content-type": contentType },
                body: "enabled=true"
            }),
            4096
        );
        assert.equal(parsed?.get("enabled"), "true", `expected valid Content-Type ${contentType} to be accepted`);
    }

    const rejectedHeaders = [
        "application/json",
        "application/x-www-form-urlencoded-evil",
        "application/x-www-form-urlencoded; charset=iso-8859-1",
        'application/x-www-form-urlencoded; charset=" utf-8 "',
        "application/x-www-form-urlencoded; boundary=---",
        "application/x-www-form-urlencoded; charset="
    ];
    for (const contentType of rejectedHeaders) {
        const parsed = await readStrictUrlEncodedFormBody(
            new NextRequest("http://console.test/api/test", {
                method: "POST",
                headers: { "content-type": contentType },
                body: "enabled=true"
            }),
            4096
        );
        assert.equal(parsed, null, `expected invalid Content-Type ${contentType} to be rejected`);
    }
});
