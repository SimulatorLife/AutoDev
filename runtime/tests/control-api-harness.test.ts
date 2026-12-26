import assert from "node:assert/strict";
import test from "node:test";

import { installControlApiCredential, makeAuthorizedRequest, withControlApiCredential } from "./support/control-api-harness.ts";

const CONTROL_VARIABLES = [
    "AUTODEV_CONTROL_API_TOKEN",
    "AUTODEV_CONTROL_VIEWERS",
    "AUTODEV_CONTROL_OPERATORS",
    "AUTODEV_CONTROL_HOST_ADMINS"
] as const;

function clearControlEnvironment(): void {
    for (const name of CONTROL_VARIABLES) delete process.env[name];
}

async function readBody(request: { readonly [Symbol.asyncIterator]?: unknown }): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request as unknown as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
}

test("the credential installer publishes the credential and removes it again", () => {
    clearControlEnvironment();
    const restore = installControlApiCredential({ token: "installed-token", operators: "installed-operator" });
    assert.equal(process.env.AUTODEV_CONTROL_API_TOKEN, "installed-token");
    assert.equal(process.env.AUTODEV_CONTROL_OPERATORS, "installed-operator");
    // An allowlist the credential does not grant is left as the environment had it.
    assert.equal(process.env.AUTODEV_CONTROL_VIEWERS, undefined);
    restore();
    assert.equal(process.env.AUTODEV_CONTROL_API_TOKEN, undefined);
    assert.equal(process.env.AUTODEV_CONTROL_OPERATORS, undefined);
});

test("the credential installer restores the value the environment carried before", () => {
    // The ambient value is written here on purpose: the restore is what this
    // test is about, and the owner cannot restore a value it never read.
    process.env.AUTODEV_CONTROL_API_TOKEN = "ambient-token";
    try {
        installControlApiCredential({ token: "installed-token" })();
        assert.equal(process.env.AUTODEV_CONTROL_API_TOKEN, "ambient-token");
    } finally {
        delete process.env.AUTODEV_CONTROL_API_TOKEN;
    }
});

test("the credential wrapper removes the credential when the run fails", async () => {
    clearControlEnvironment();
    await assert.rejects(
        withControlApiCredential({ token: "installed-token" }, async () => {
            throw new Error("the operation failed");
        }),
        /the operation failed/u
    );
    assert.equal(process.env.AUTODEV_CONTROL_API_TOKEN, undefined);
});

test("an authorized request carries the service credential and the actor claim", async () => {
    const payload = JSON.stringify({ name: "value" });
    const request = makeAuthorizedRequest("POST", "/control/operations/example", {
        body: { name: "value" },
        actor: "operator-actor",
        token: "request-token"
    });
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/control/operations/example");
    assert.equal(request.headers.authorization, "Bearer request-token");
    assert.equal(request.headers["x-autodev-actor"], "operator-actor");
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers["content-length"], String(Buffer.byteLength(payload)));
    assert.equal(await readBody(request), payload);
});

test("an authorized request may state that it carries neither credential nor actor", () => {
    const request = makeAuthorizedRequest("GET", "/control/operations/example", { actor: null, token: null });
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers["x-autodev-actor"], undefined);
});
