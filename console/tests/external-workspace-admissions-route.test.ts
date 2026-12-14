import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID } from "@simulatorlife/autodev-core";
import { NextRequest } from "next/server.js";

import * as route from "../app/api/mcp-gateway/external-workspaces/route.ts";

const ROUTE_PATH = "/api/mcp-gateway/external-workspaces";
const REVISION = "a".repeat(64);
const CONVERSATION = "0123456789abcdef01234567";
const ADMISSIONS_STATUS = {
    schema: EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
    revision: REVISION,
    bindings: [],
    pending: []
};

function formRequest(
    fields: Array<[string, string]>,
    options: {
        origin?: string | null;
        secFetchSite?: string;
    } = {}
): NextRequest {
    const headers: Record<string, string> = {
        accept: "*/*",
        host: "console.test",
        "sec-fetch-site": options.secFetchSite ?? "same-origin",
        "content-type": "application/x-www-form-urlencoded"
    };
    const origin = options.origin === undefined ? "https://console.test" : options.origin;
    if (origin !== null) headers.origin = origin;
    return new NextRequest(`https://console.test${ROUTE_PATH}`, {
        method: "POST",
        headers,
        body: new URLSearchParams(fields).toString()
    });
}

interface SentRequest {
    readonly url: string;
    readonly method: string;
    readonly body: Record<string, unknown>;
}

async function withMockedControlApi<T>(
    respond: () => Response | Promise<Response>,
    run: () => Promise<T>,
    options: { omitToken?: boolean } = {}
): Promise<{ readonly sent: SentRequest[]; readonly result: T }> {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousTokenFile = process.env.AUTODEV_CONTROL_API_TOKEN_FILE;
    const previousCodexHome = process.env.CODEX_HOME;
    const previousUrl = process.env.AUTODEV_CONTROL_API_URL;
    if (options.omitToken) {
        delete process.env.AUTODEV_CONTROL_API_TOKEN;
        process.env.AUTODEV_CONTROL_API_TOKEN_FILE = "/nonexistent/autodev-token";
        process.env.CODEX_HOME = "/nonexistent/autodev-codex-home";
    } else {
        process.env.AUTODEV_CONTROL_API_TOKEN = "t".repeat(64);
    }
    process.env.AUTODEV_CONTROL_API_URL = "http://127.0.0.1:4101";
    const sent: SentRequest[] = [];
    const fetchMock = mock.method(globalThis, "fetch", (async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const bodyText = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
        sent.push({
            url: request.url,
            method: request.method,
            body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {}
        });
        return respond();
    }) as typeof fetch);
    try {
        const result = await run();
        return { sent, result };
    } finally {
        fetchMock.mock.restore();
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousTokenFile === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN_FILE;
        else process.env.AUTODEV_CONTROL_API_TOKEN_FILE = previousTokenFile;
        if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousCodexHome;
        if (previousUrl === undefined) delete process.env.AUTODEV_CONTROL_API_URL;
        else process.env.AUTODEV_CONTROL_API_URL = previousUrl;
    }
}

test("external-workspaces Console route forwards valid admit, rebind, and revoke operations", async () => {
    const admitRun = await withMockedControlApi(
        () => Response.json({ ok: true, data: ADMISSIONS_STATUS }, { status: 200 }),
        () =>
            route.POST(
                formRequest([
                    ["action", "admit"],
                    ["expectedRevision", REVISION],
                    ["conversationKey", CONVERSATION.toUpperCase()],
                    ["role", "orchestrator"],
                    ["workspace", "/Users/operator/Projects/other-repo"]
                ])
            )
    );
    assert.equal(admitRun.result.status, 303);
    assert.equal(admitRun.result.headers.get("location"), "/mcps?external=ok");
    assert.equal(admitRun.sent.length, 1);
    assert.equal(admitRun.sent[0]!.url, "http://127.0.0.1:4101/control/operations/admit-external-workspace");
    assert.equal(admitRun.sent[0]!.method, "POST");
    assert.deepEqual(admitRun.sent[0]!.body, {
        expectedRevision: REVISION,
        conversationKey: CONVERSATION,
        role: "orchestrator",
        workspace: "/Users/operator/Projects/other-repo"
    });

    const rebindRun = await withMockedControlApi(
        () => Response.json({ ok: true, data: ADMISSIONS_STATUS }, { status: 200 }),
        () =>
            route.POST(
                formRequest([
                    ["action", "admit"],
                    ["expectedRevision", REVISION],
                    ["conversationKey", CONVERSATION],
                    ["role", "orchestrator"],
                    ["workspace", "/Users/operator/Projects/second-repo"],
                    ["rebind", "1"]
                ])
            )
    );
    assert.equal(rebindRun.result.headers.get("location"), "/mcps?external=ok");
    assert.equal(rebindRun.sent[0]!.url, "http://127.0.0.1:4101/control/operations/admit-external-workspace");
    assert.deepEqual(rebindRun.sent[0]!.body, {
        expectedRevision: REVISION,
        conversationKey: CONVERSATION,
        role: "orchestrator",
        workspace: "/Users/operator/Projects/second-repo",
        rebind: true
    });

    const revokeRun = await withMockedControlApi(
        () => Response.json({ ok: true, data: ADMISSIONS_STATUS }, { status: 200 }),
        () =>
            route.POST(
                formRequest([
                    ["action", "revoke"],
                    ["expectedRevision", REVISION],
                    ["conversationKey", CONVERSATION],
                    ["role", "orchestrator"]
                ])
            )
    );
    assert.equal(revokeRun.result.headers.get("location"), "/mcps?external=ok");
    assert.equal(revokeRun.sent[0]!.url, "http://127.0.0.1:4101/control/operations/revoke-external-workspace");
    assert.deepEqual(revokeRun.sent[0]!.body, {
        expectedRevision: REVISION,
        conversationKey: CONVERSATION,
        role: "orchestrator"
    });
});

test("external-workspaces Console route rejects cross-origin, malformed, and unauthorized requests without calling Control API", async () => {
    const invalidCases: Array<{ label: string; req: NextRequest }> = [
        {
            label: "cross-site origin",
            req: formRequest(
                [
                    ["action", "revoke"],
                    ["expectedRevision", REVISION],
                    ["conversationKey", CONVERSATION],
                    ["role", "orchestrator"]
                ],
                { origin: "https://evil.example", secFetchSite: "cross-site" }
            )
        },
        {
            label: "invalid conversation digest",
            req: formRequest([
                ["action", "revoke"],
                ["expectedRevision", REVISION],
                ["conversationKey", "not-a-digest"],
                ["role", "orchestrator"]
            ])
        },
        {
            label: "invalid revision",
            req: formRequest([
                ["action", "revoke"],
                ["expectedRevision", "short"],
                ["conversationKey", CONVERSATION],
                ["role", "orchestrator"]
            ])
        },
        {
            label: "admit missing workspace",
            req: formRequest([
                ["action", "admit"],
                ["expectedRevision", REVISION],
                ["conversationKey", CONVERSATION],
                ["role", "orchestrator"]
            ])
        },
        {
            label: "revoke with unexpected extra field",
            req: formRequest([
                ["action", "revoke"],
                ["expectedRevision", REVISION],
                ["conversationKey", CONVERSATION],
                ["role", "orchestrator"],
                ["workspace", "/tmp/extra"]
            ])
        },
        {
            label: "unknown action",
            req: formRequest([
                ["action", "delete"],
                ["expectedRevision", REVISION],
                ["conversationKey", CONVERSATION],
                ["role", "orchestrator"]
            ])
        }
    ];

    for (const { label, req } of invalidCases) {
        const run = await withMockedControlApi(
            () => Response.json({ ok: true }, { status: 200 }),
            () => route.POST(req)
        );
        assert.equal(run.sent.length, 0, `${label} should not call Control API`);
        assert.equal(run.result.headers.get("location"), "/mcps?external=failed", `${label} should redirect to failed`);
    }

    // Missing Control API credential fails closed without calling upstream.
    const noToken = await withMockedControlApi(
        () => Response.json({ ok: true }, { status: 200 }),
        () =>
            route.POST(
                formRequest([
                    ["action", "revoke"],
                    ["expectedRevision", REVISION],
                    ["conversationKey", CONVERSATION],
                    ["role", "orchestrator"]
                ])
            ),
        { omitToken: true }
    );
    assert.equal(noToken.sent.length, 0);
    assert.equal(noToken.result.headers.get("location"), "/mcps?external=failed");

    // Upstream Control API refusal (409 conflict) redirects to failed.
    const conflict = await withMockedControlApi(
        () => Response.json({ error: "conflict" }, { status: 409 }),
        () =>
            route.POST(
                formRequest([
                    ["action", "admit"],
                    ["expectedRevision", REVISION],
                    ["conversationKey", CONVERSATION],
                    ["role", "orchestrator"],
                    ["workspace", "/Users/operator/Projects/other-repo"]
                ])
            )
    );
    assert.equal(conflict.sent.length, 1);
    assert.equal(conflict.result.headers.get("location"), "/mcps?external=failed");
});
