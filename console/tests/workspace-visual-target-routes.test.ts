import assert from "node:assert/strict";
import test, { mock } from "node:test";

import type { ControlApiWorkspaceVisualPlaytestTargetsResponse } from "@simulatorlife/autodev-core";
import { NextRequest } from "next/server.js";

import { POST as REVOKE_POST } from "../app/api/workspaces/[owner]/[repository]/playtesting-visual-targets/[targetId]/revoke/route.ts";
import { POST } from "../app/api/workspaces/[owner]/[repository]/playtesting-visual-targets/route.ts";

const WORKSPACE_ID = "SimulatorLife/FixtureGame";

function formRequest(): NextRequest {
    const form = new URLSearchParams({
        returnTo: "/workspaces/SimulatorLife/FixtureGame",
        workspaceId: WORKSPACE_ID,
        expectedRevision: "",
        targetId: "racinggame-local",
        name: "RacingGame local browser",
        entryUrl: "http://localhost:5173/",
        additionalOrigins: "https://assets.example.test",
        controlTimingClass: "turn-based",
        entryRequirements: "none",
        episodeCount: "1",
        maxStepsPerEpisode: "80",
        wallTimeMs: "120000",
        smartRequestsPerEpisode: "30",
        smartTokensPerEpisode: "25000",
        screenshotCountPerEpisode: "160",
        artifactBytesPerEpisode: String(64 * 1024 * 1024)
    });
    form.append("inputCapabilities", "keyboard");
    form.append("inputCapabilities", "pointer");
    return new NextRequest("http://console.test/api/workspaces/SimulatorLife/FixtureGame/playtesting-visual-targets", {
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

function targetResponse(): ControlApiWorkspaceVisualPlaytestTargetsResponse {
    return {
        schema: "autodev-control-workspace-visual-playtest-targets-v1",
        workspaceId: WORKSPACE_ID,
        workspaceEnabled: true,
        targets: [
            {
                schema: "autodev-workspace-visual-playtest-target-v1",
                workspaceId: WORKSPACE_ID,
                targetId: "racinggame-local",
                revision: 1,
                approvalId: "visual-approval-1",
                name: "RacingGame local browser",
                entryUrl: "http://localhost:5173/",
                allowedOrigins: ["http://localhost:5173", "https://assets.example.test"],
                inputCapabilities: ["keyboard", "pointer"],
                controlTimingClass: "turn-based",
                entryRequirements: "none",
                sandboxProfile: "transient-browser-profile",
                capturePolicy: "screenshots-only-redact-or-refuse",
                limits: {
                    episodeCount: 1,
                    maxStepsPerEpisode: 80,
                    wallTimeMs: 120_000,
                    smartRequestsPerEpisode: 30,
                    smartTokensPerEpisode: 25_000,
                    screenshotCountPerEpisode: 160,
                    artifactBytesPerEpisode: 64 * 1024 * 1024
                },
                approvedAt: "2026-10-16T12:00:00.000Z",
                approvedBy: "autodev-local",
                revokedAt: null,
                revokedBy: null,
                revocationReason: null
            }
        ]
    };
}

function operationResponse(data: unknown, command: string): Response {
    return Response.json({
        ok: true,
        data,
        meta: { command, duration: "1ms" }
    });
}

test("same-origin target form pins exact origins and grants no shell or repository authority", async () => {
    const prior = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        baseUrl: process.env.AUTODEV_CONTROL_API_BASE_URL
    };

    process.env.AUTODEV_CONTROL_API_TOKEN = "visual-target-route-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4191";
    let outboundUrl = "";
    let outboundBody: Record<string, unknown> | null = null;
    let outboundActor: string | null = null;
    const fetchMock1 = mock.method(globalThis, "fetch", (async (input, init) => {
        const upstream = input instanceof Request ? input : new Request(input, init);
        outboundUrl = upstream.url;
        outboundActor = upstream.headers.get("X-AutoDev-Actor");
        outboundBody = (await upstream.clone().json()) as Record<string, unknown>;
        return operationResponse(targetResponse(), "approve-workspace-visual-playtest-target");
    }) as typeof fetch);
    try {
        const response = await POST(formRequest(), {
            params: Promise.resolve({
                owner: "SimulatorLife",
                repository: "FixtureGame"
            })
        });
        assert.equal(response.status, 200);
        const envelope = (await response.json()) as {
            kind: string;
            data: ControlApiWorkspaceVisualPlaytestTargetsResponse;
        };
        assert.equal(envelope.kind, "ok");
        assert.equal(envelope.data.targets[0]?.entryUrl, "http://localhost:5173/");
        assert.equal(outboundUrl, "http://127.0.0.1:4191/control/operations/approve-workspace-visual-playtest-target");
        assert.equal(outboundActor, "autodev-local");
        const forwardedBody = outboundBody as Record<string, unknown> | null;
        assert.ok(forwardedBody);
        assert.deepEqual(forwardedBody.allowedOrigins, ["http://localhost:5173", "https://assets.example.test"]);
        assert.deepEqual(forwardedBody.inputCapabilities, ["keyboard", "pointer"]);
        assert.equal(forwardedBody.sandboxProfile, undefined);
        assert.equal(forwardedBody.shellCommand, undefined);
        assert.doesNotMatch(JSON.stringify(envelope), /visual-target-route-test-token/u);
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
        approvalId: "visual-approval-1",
        reason: "Approved origin no longer serves the game.",
        ...extra
    });
}

function revocationRequest(form: URLSearchParams): NextRequest {
    return new NextRequest("http://console.test/api/workspaces/SimulatorLife/FixtureGame/playtesting-visual-targets/racinggame-local/revoke", {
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

test("visual target revocation accepts the body the Console manager sends", async () => {
    const prior = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        baseUrl: process.env.AUTODEV_CONTROL_API_BASE_URL
    };

    process.env.AUTODEV_CONTROL_API_TOKEN = "visual-target-revoke-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4191";
    let outboundUrl = "";
    let outboundBody: Record<string, unknown> | null = null;
    const fetchMock2 = mock.method(globalThis, "fetch", (async (input, init) => {
        const upstream = input instanceof Request ? input : new Request(input, init);
        outboundUrl = upstream.url;
        outboundBody = (await upstream.clone().json()) as Record<string, unknown>;
        return operationResponse(targetResponse(), "revoke-workspace-visual-playtest-target");
    }) as typeof fetch);
    try {
        // The Console route binds its path parameter into the canonical operation
        // input, which carries target identity in its generated request schema.
        const response = await REVOKE_POST(revocationRequest(revocationForm()), {
            params: Promise.resolve({
                owner: "SimulatorLife",
                repository: "FixtureGame",
                targetId: "racinggame-local"
            })
        });
        assert.equal(response.status, 200);
        const envelope = (await response.json()) as {
            kind: string;
            data: ControlApiWorkspaceVisualPlaytestTargetsResponse;
        };
        assert.equal(envelope.kind, "ok");
        assert.equal(outboundUrl, "http://127.0.0.1:4191/control/operations/revoke-workspace-visual-playtest-target");
        const forwardedBody = outboundBody as Record<string, unknown> | null;
        assert.ok(forwardedBody);
        assert.equal(forwardedBody.expectedRevision, 1);
        assert.equal(forwardedBody.approvalId, "visual-approval-1");
        assert.equal(forwardedBody.reason, "Approved origin no longer serves the game.");
        assert.equal(forwardedBody.targetId, "racinggame-local");
    } finally {
        fetchMock2.mock.restore();
        if (prior.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = prior.token;
        if (prior.baseUrl === undefined) delete process.env.AUTODEV_CONTROL_API_BASE_URL;
        else process.env.AUTODEV_CONTROL_API_BASE_URL = prior.baseUrl;
    }
});

test("visual target revocation refuses a body that repeats the routed target id", async () => {
    let isCalled = false;
    const fetchMock3 = mock.method(globalThis, "fetch", (async () => {
        isCalled = true;
        return operationResponse(targetResponse(), "approve-workspace-visual-playtest-target");
    }) as typeof fetch);
    try {
        const response = await REVOKE_POST(revocationRequest(revocationForm({ targetId: "racinggame-local" })), {
            params: Promise.resolve({
                owner: "SimulatorLife",
                repository: "FixtureGame",
                targetId: "racinggame-local"
            })
        });
        assert.equal(response.status, 400);
        assert.equal(isCalled, false);
    } finally {
        fetchMock3.mock.restore();
    }
});

test("visual target form refuses cross-origin mutation before calling Runtime", async () => {
    let isCalled = false;
    const fetchMock4 = mock.method(globalThis, "fetch", (async () => {
        isCalled = true;
        return Response.json(targetResponse());
    }) as typeof fetch);
    try {
        const request = formRequest();
        const crossOriginRequest = new NextRequest(request.url, {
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
        const response = await POST(crossOriginRequest, {
            params: Promise.resolve({
                owner: "SimulatorLife",
                repository: "FixtureGame"
            })
        });
        assert.equal(response.status, 403);
        assert.equal(isCalled, false);
    } finally {
        fetchMock4.mock.restore();
    }
});

/**
Answer a target mutation with one Runtime refusal and every target read with
the current approvals, counting how often the route re-read them.
*/
async function submitRefusedTarget(status: number, code: string, submit: () => Promise<Response>) {
    const prior = { token: process.env.AUTODEV_CONTROL_API_TOKEN, baseUrl: process.env.AUTODEV_CONTROL_API_BASE_URL };
    process.env.AUTODEV_CONTROL_API_TOKEN = "visual-target-refusal-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4191";
    let reads = 0;
    const fetchMock = mock.method(globalThis, "fetch", (async (input, init) => {
        const upstream = input instanceof Request ? input : new Request(input, init);
        if (upstream.method === "GET") {
            reads += 1;
            return operationResponse(targetResponse(), "list-workspace-visual-playtest-targets");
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
    { name: "a stale revision", status: 409, code: "autodev_workspace_visual_target_revision_conflict", refusal: "conflicted" },
    { name: "a non-operator credential", status: 403, code: "autodev_workspace_visual_target_forbidden", refusal: "forbidden" },
    { name: "a disabled workspace", status: 403, code: "autodev_workspace_visual_target_disabled", refusal: "forbidden" }
] as const) {
    test(`${refused.name} is refused as ${refused.refusal} beside the freshly read targets`, async () => {
        const approve = await submitRefusedTarget(refused.status, refused.code, () =>
            POST(formRequest(), { params: Promise.resolve({ owner: "SimulatorLife", repository: "FixtureGame" }) })
        );
        const revoke = await submitRefusedTarget(refused.status, refused.code, () =>
            REVOKE_POST(revocationRequest(revocationForm()), {
                params: Promise.resolve({ owner: "SimulatorLife", repository: "FixtureGame", targetId: "racinggame-local" })
            })
        );
        for (const result of [approve, revoke]) {
            assert.equal(result.status, refused.status);
            assert.deepEqual(result.body, { kind: "refused", refusal: refused.refusal, currentTargets: targetResponse() });
            assert.equal(result.reads, 1);
        }
    });
}

test("a visual target revocation without a reason is refused before the request", async () => {
    let isCalled = false;
    const fetchMock = mock.method(globalThis, "fetch", (async () => {
        isCalled = true;
        return operationResponse(targetResponse(), "revoke-workspace-visual-playtest-target");
    }) as typeof fetch);
    try {
        const response = await REVOKE_POST(revocationRequest(revocationForm({ reason: " " })), {
            params: Promise.resolve({ owner: "SimulatorLife", repository: "FixtureGame", targetId: "racinggame-local" })
        });
        assert.equal(response.status, 400);
        assert.equal(isCalled, false);
    } finally {
        fetchMock.mock.restore();
    }
});
