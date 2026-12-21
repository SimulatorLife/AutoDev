import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID, type ControlApiWorkspacePlaytestingGrantResponse } from "@simulatorlife/autodev-core";
import { NextRequest } from "next/server.js";

import { POST as REVOKE_POST } from "../app/api/workspaces/[owner]/[repository]/playtesting-grant/revoke/route.ts";
import { POST } from "../app/api/workspaces/[owner]/[repository]/playtesting-grant/route.ts";
import { PLAYTESTING_LIMITS, workspacePlaytestingGrant } from "./support/workspace-playtesting-grant.ts";

const WORKSPACE_ID = "SimulatorLife/FixtureGame";
const GRANT_URL = "http://console.test/api/workspaces/SimulatorLife/FixtureGame/playtesting-grant";
const ROUTE_CONTEXT = { params: Promise.resolve({ owner: "SimulatorLife", repository: "FixtureGame" }) };

function crossOriginRequest(url: string): NextRequest {
    return new NextRequest(url, {
        method: "POST",
        headers: {
            origin: "https://attacker.example",
            host: "console.test",
            "sec-fetch-site": "cross-site",
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({ workspaceId: WORKSPACE_ID })
    });
}

function sameOriginRequest(url: string, form: URLSearchParams): NextRequest {
    return new NextRequest(url, {
        method: "POST",
        headers: {
            origin: "http://console.test",
            host: "console.test",
            "sec-fetch-site": "same-origin",
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded"
        },
        body: form
    });
}

function approvalForm(overrides: Record<string, string> = {}): URLSearchParams {
    const form = new URLSearchParams({
        returnTo: "/workspaces/SimulatorLife/FixtureGame",
        workspaceId: WORKSPACE_ID,
        expectedRevision: "",
        allowRunningUrl: "true",
        allowRegistryInstall: "false",
        evidenceRetentionDays: "14",
        issueReporting: "off",
        ...overrides
    });
    for (const [limit, value] of Object.entries(PLAYTESTING_LIMITS)) {
        if (!form.has(limit)) form.set(limit, String(value));
    }
    form.append("inputKinds", "keyboard");
    form.append("inputKinds", "pointer");
    return form;
}

function approvalRequest(form: URLSearchParams = approvalForm()): NextRequest {
    return sameOriginRequest(GRANT_URL, form);
}

function grantResponse(): ControlApiWorkspacePlaytestingGrantResponse {
    return {
        schema: CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID,
        workspaceId: WORKSPACE_ID,
        workspaceEnabled: true,
        grant: workspacePlaytestingGrant(WORKSPACE_ID)
    };
}

function operationResponse(data: unknown, command: string): Response {
    return Response.json({
        ok: true,
        data,
        meta: { command, duration: "1ms" }
    });
}

test("a same-origin approval forwards exactly the terms the form stated", async () => {
    const prior = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        baseUrl: process.env.AUTODEV_CONTROL_API_BASE_URL
    };

    process.env.AUTODEV_CONTROL_API_TOKEN = "playtesting-grant-route-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4191";
    let outboundUrl = "";
    let outboundBody: Record<string, unknown> | null = null;
    let outboundActor: string | null = null;
    const fetchMock1 = mock.method(globalThis, "fetch", (async (input, init) => {
        const upstream = input instanceof Request ? input : new Request(input, init);
        outboundUrl = upstream.url;
        outboundActor = upstream.headers.get("X-AutoDev-Actor");
        outboundBody = (await upstream.clone().json()) as Record<string, unknown>;
        return operationResponse(grantResponse(), "approve-workspace-playtesting-grant");
    }) as typeof fetch);
    try {
        const response = await POST(approvalRequest(), ROUTE_CONTEXT);
        assert.equal(response.status, 200);
        const envelope = (await response.json()) as {
            kind: string;
            data: ControlApiWorkspacePlaytestingGrantResponse;
        };
        assert.equal(envelope.kind, "ok");
        assert.equal(envelope.data.grant?.grantId, "grant-fixture-1");
        assert.equal(outboundUrl, "http://127.0.0.1:4191/control/operations/approve-workspace-playtesting-grant");
        assert.equal(outboundActor, "autodev-local");
        const forwardedBody = outboundBody as Record<string, unknown> | null;
        assert.ok(forwardedBody);
        assert.deepEqual(forwardedBody, {
            workspaceId: WORKSPACE_ID,
            expectedRevision: null,
            limits: PLAYTESTING_LIMITS,
            inputKinds: ["keyboard", "pointer"],
            allowRegistryInstall: false,
            allowRunningUrl: true,
            evidenceRetentionDays: 14,
            issueReporting: "off"
        });
        assert.doesNotMatch(JSON.stringify(envelope), /playtesting-grant-route-test-token/u);
    } finally {
        fetchMock1.mock.restore();
        if (prior.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = prior.token;
        if (prior.baseUrl === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = prior.baseUrl;
    }
});

function revocationForm(extra: Record<string, string> = {}): URLSearchParams {
    return new URLSearchParams({
        returnTo: "/workspaces/SimulatorLife/FixtureGame",
        workspaceId: WORKSPACE_ID,
        expectedRevision: "1",
        grantId: "grant-fixture-1",
        reason: "The game is no longer ready for playtests.",
        ...extra
    });
}

function revocationRequest(form: URLSearchParams): NextRequest {
    return sameOriginRequest(`${GRANT_URL}/revoke`, form);
}

test("grant revocation accepts the body the Console manager sends", async () => {
    const prior = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        baseUrl: process.env.AUTODEV_CONTROL_API_BASE_URL
    };

    process.env.AUTODEV_CONTROL_API_TOKEN = "playtesting-grant-revoke-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4191";
    let outboundUrl = "";
    let outboundBody: Record<string, unknown> | null = null;
    const fetchMock2 = mock.method(globalThis, "fetch", (async (input, init) => {
        const upstream = input instanceof Request ? input : new Request(input, init);
        outboundUrl = upstream.url;
        outboundBody = (await upstream.clone().json()) as Record<string, unknown>;
        return operationResponse(grantResponse(), "revoke-workspace-playtesting-grant");
    }) as typeof fetch);
    try {
        const response = await REVOKE_POST(revocationRequest(revocationForm()), ROUTE_CONTEXT);
        assert.equal(response.status, 200);
        const envelope = (await response.json()) as {
            kind: string;
            data: ControlApiWorkspacePlaytestingGrantResponse;
        };
        assert.equal(envelope.kind, "ok");
        assert.equal(outboundUrl, "http://127.0.0.1:4191/control/operations/revoke-workspace-playtesting-grant");
        const forwardedBody = outboundBody as Record<string, unknown> | null;
        assert.ok(forwardedBody);
        assert.equal(forwardedBody.expectedRevision, 1);
        assert.equal(forwardedBody.grantId, "grant-fixture-1");
        assert.equal(forwardedBody.reason, "The game is no longer ready for playtests.");
    } finally {
        fetchMock2.mock.restore();
        if (prior.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = prior.token;
        if (prior.baseUrl === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = prior.baseUrl;
    }
});

for (const [name, submit] of [
    ["an approval naming another workspace", () => POST(approvalRequest(approvalForm({ workspaceId: "SimulatorLife/OtherGame" })), ROUTE_CONTEXT)],
    ["an approval with a field the grant does not have", () => POST(approvalRequest(approvalForm({ entryUrl: "http://localhost/" })), ROUTE_CONTEXT)],
    ["an approval with a limit above the product's", () => POST(approvalRequest(approvalForm({ episodeCount: "100000" })), ROUTE_CONTEXT)],
    ["an approval whose permission is not stated", () => POST(approvalRequest(approvalForm({ allowRunningUrl: "" })), ROUTE_CONTEXT)],
    [
        "a revocation naming another workspace",
        () => REVOKE_POST(revocationRequest(revocationForm({ workspaceId: "SimulatorLife/OtherGame" })), ROUTE_CONTEXT)
    ]
] as const) {
    test(`${name} is refused before Runtime is called`, async () => {
        let isCalled = false;
        const fetchMock = mock.method(globalThis, "fetch", (async () => {
            isCalled = true;
            return operationResponse(grantResponse(), "approve-workspace-playtesting-grant");
        }) as typeof fetch);
        try {
            assert.equal((await submit()).status, 400);
            assert.equal(isCalled, false);
        } finally {
            fetchMock.mock.restore();
        }
    });
}

test("grant approval and revocation refuse cross-origin mutations before calling Runtime", async () => {
    let isCalled = false;
    const fetchMock4 = mock.method(globalThis, "fetch", (async () => {
        isCalled = true;
        return Response.json(grantResponse());
    }) as typeof fetch);
    try {
        const approvalResponse = await POST(crossOriginRequest(GRANT_URL), ROUTE_CONTEXT);
        const revocationResponse = await REVOKE_POST(crossOriginRequest(`${GRANT_URL}/revoke`), ROUTE_CONTEXT);
        assert.equal(approvalResponse.status, 403);
        assert.equal(revocationResponse.status, 403);
        assert.equal(isCalled, false);
    } finally {
        fetchMock4.mock.restore();
    }
});

/**
Answer a grant mutation with one Runtime refusal and every grant read with the
current grant, counting how often the route re-read it.
*/
async function submitRefusedMutation(status: number, code: string, submit: () => Promise<Response>) {
    const prior = { token: process.env.AUTODEV_CONTROL_API_TOKEN, baseUrl: process.env.AUTODEV_CONTROL_API_BASE_URL };
    process.env.AUTODEV_CONTROL_API_TOKEN = "playtesting-grant-refusal-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4191";
    let reads = 0;
    const fetchMock = mock.method(globalThis, "fetch", (async (input, init) => {
        const upstream = input instanceof Request ? input : new Request(input, init);
        if (upstream.method === "GET") {
            reads += 1;
            return operationResponse(grantResponse(), "list-workspace-playtesting-grant");
        }
        return Response.json({ ok: false, error: { code, message: "Refused." } }, { status });
    }) as typeof fetch);
    try {
        const response = await submit();
        return { status: response.status, body: (await response.json()) as Record<string, unknown>, reads };
    } finally {
        fetchMock.mock.restore();
        if (prior.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = prior.token;
        if (prior.baseUrl === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = prior.baseUrl;
    }
}

for (const refused of [
    { name: "a stale revision", status: 409, code: "autodev_workspace_playtesting_grant_revision_conflict", refusal: "conflicted" },
    { name: "a non-operator credential", status: 403, code: "autodev_control_api_forbidden", refusal: "forbidden" },
    { name: "a disabled workspace", status: 403, code: "autodev_workspace_playtesting_grant_disabled", refusal: "forbidden" }
] as const) {
    test(`${refused.name} is refused as ${refused.refusal} beside the freshly read grant`, async () => {
        const approve = await submitRefusedMutation(refused.status, refused.code, () => POST(approvalRequest(), ROUTE_CONTEXT));
        const revoke = await submitRefusedMutation(refused.status, refused.code, () =>
            REVOKE_POST(revocationRequest(revocationForm()), ROUTE_CONTEXT)
        );
        for (const result of [approve, revoke]) {
            assert.equal(result.status, refused.status);
            assert.deepEqual(result.body, { kind: "refused", refusal: refused.refusal, current: grantResponse() });
            assert.equal(result.reads, 1);
        }
    });
}

test("a grant revocation without a reason is refused before the request", async () => {
    let isCalled = false;
    const fetchMock = mock.method(globalThis, "fetch", (async () => {
        isCalled = true;
        return operationResponse(grantResponse(), "revoke-workspace-playtesting-grant");
    }) as typeof fetch);
    try {
        const response = await REVOKE_POST(revocationRequest(revocationForm({ reason: " " })), ROUTE_CONTEXT);
        assert.equal(response.status, 400);
        assert.equal(isCalled, false);
    } finally {
        fetchMock.mock.restore();
    }
});
