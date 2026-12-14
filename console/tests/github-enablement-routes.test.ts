import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { NextRequest } from "next/server.js";

import * as jobRoute from "../app/api/github/jobs/[jobId]/route.ts";
import * as workflowRoute from "../app/api/github/workflows/[workflowId]/route.ts";

const REVISION = "a".repeat(64);
const WORKFLOW_ID = "_scheduler.yml";
const JOB_ID = "scheduler:plan-and-dispatch";

function formRequest(
    path: string,
    fields: Record<string, string>,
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
    return new NextRequest(`https://console.test${path}`, {
        method: "POST",
        headers,
        body: new URLSearchParams(fields).toString()
    });
}

interface CapturedRequest {
    readonly url: string;
    readonly method: string;
    readonly body: Record<string, unknown>;
}

async function withMockedControlApi<T>(
    respond: () => Response | Promise<Response>,
    run: () => Promise<T>,
    options: { omitToken?: boolean } = {}
): Promise<{ readonly sent: CapturedRequest[]; readonly stderrLines: string[]; readonly result: T }> {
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

    const sent: CapturedRequest[] = [];
    const stderrLines: string[] = [];
    const fetchMock = mock.method(globalThis, "fetch", (async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const bodyText = await request.clone().text();
        sent.push({
            url: request.url,
            method: request.method,
            body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {}
        });
        return respond();
    }) as typeof fetch);
    const stderrMock = mock.method(process.stderr, "write", ((chunk: string | Uint8Array): boolean => {
        stderrLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
    }) as typeof process.stderr.write);

    try {
        const result = await run();
        return { sent, stderrLines, result };
    } finally {
        fetchMock.mock.restore();
        stderrMock.mock.restore();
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

function workflowOkResponse() {
    return Response.json({
        ok: true,
        data: {
            schema: "autodev-control-github-workflow-enablement-v1",
            repository: "SimulatorLife/AutoDev",
            workflowId: WORKFLOW_ID,
            actionsWorkflowId: 101,
            enabled: false,
            previousState: "active",
            observedState: "disabled_manually",
            confirmed: true,
            actor: "autodev-local"
        }
    });
}

function jobOkResponse() {
    return Response.json({
        ok: true,
        data: {
            schema: "autodev-control-github-managed-job-patch-v1",
            jobId: JOB_ID,
            workflowId: WORKFLOW_ID,
            enabled: false,
            previous: true,
            revision: "b".repeat(64),
            observedEnabled: false,
            confirmed: true,
            policyScope: "local_checkout",
            remoteApplied: false,
            actor: "autodev-local"
        }
    });
}

test("GitHub workflow and managed-job routes forward valid PATCH mutations and preserve list filters", async () => {
    const workflowRun = await withMockedControlApi(
        () => workflowOkResponse(),
        () =>
            workflowRoute.POST(
                formRequest(`/api/github/workflows/${WORKFLOW_ID}`, {
                    workflowId: WORKFLOW_ID,
                    enabled: "false",
                    expectedState: "active",
                    returnTo: "/github?state=active"
                }),
                { params: Promise.resolve({ workflowId: WORKFLOW_ID }) }
            )
    );
    assert.equal(workflowRun.result.status, 303);
    assert.equal(
        workflowRun.result.headers.get("location"),
        `/github?state=active&mutation=updated&mutationKind=workflow&mutationTarget=${WORKFLOW_ID}`
    );
    assert.equal(workflowRun.stderrLines.length, 0);
    assert.equal(workflowRun.sent.length, 1);
    assert.equal(workflowRun.sent[0]!.url, "http://127.0.0.1:4101/control/operations/update-github-workflow-enablement");
    assert.equal(workflowRun.sent[0]!.method, "PATCH");
    assert.deepEqual(workflowRun.sent[0]!.body, {
        workflowId: WORKFLOW_ID,
        enabled: false,
        expectedState: "active"
    });

    const jobRun = await withMockedControlApi(
        () => jobOkResponse(),
        () =>
            jobRoute.POST(
                formRequest(`/api/github/jobs/${JOB_ID}`, {
                    jobId: JOB_ID,
                    enabled: "false",
                    expectedRevision: REVISION,
                    returnTo: "/github?outcome=failed"
                }),
                { params: Promise.resolve({ jobId: JOB_ID }) }
            )
    );
    assert.equal(jobRun.result.status, 303);
    assert.equal(
        jobRun.result.headers.get("location"),
        `/github?outcome=failed&mutation=updated&mutationKind=job&mutationTarget=${encodeURIComponent(JOB_ID)}`
    );
    assert.equal(jobRun.stderrLines.length, 0);
    assert.equal(jobRun.sent.length, 1);
    assert.equal(jobRun.sent[0]!.url, "http://127.0.0.1:4101/control/operations/update-github-managed-job-enablement");
    assert.equal(jobRun.sent[0]!.method, "PATCH");
    assert.deepEqual(jobRun.sent[0]!.body, {
        jobId: JOB_ID,
        enabled: false,
        expectedRevision: REVISION
    });
});

test("GitHub enablement routes reject cross-origin, malformed, and unconfigured requests without calling Runtime", async () => {
    const crossOriginWorkflow = await withMockedControlApi(
        () => workflowOkResponse(),
        () =>
            workflowRoute.POST(
                formRequest(
                    `/api/github/workflows/${WORKFLOW_ID}`,
                    { workflowId: WORKFLOW_ID, enabled: "false", expectedState: "active", returnTo: "/github" },
                    { origin: "https://evil.example", secFetchSite: "cross-site" }
                ),
                { params: Promise.resolve({ workflowId: WORKFLOW_ID }) }
            )
    );
    assert.equal(crossOriginWorkflow.sent.length, 0);
    assert.equal(
        crossOriginWorkflow.result.headers.get("location"),
        `/github?mutation=forbidden&mutationKind=workflow&mutationTarget=${WORKFLOW_ID}`
    );
    assert.match(crossOriginWorkflow.stderrLines[0] ?? "", /"cause":"cross_origin"/u);

    const invalidTargetJob = await withMockedControlApi(
        () => jobOkResponse(),
        () =>
            jobRoute.POST(
                formRequest("/api/github/jobs/invalid$target", {
                    jobId: "invalid$target",
                    enabled: "true",
                    expectedRevision: REVISION,
                    returnTo: "/github"
                }),
                { params: Promise.resolve({ jobId: "invalid$target" }) }
            )
    );
    assert.equal(invalidTargetJob.sent.length, 0);
    assert.equal(invalidTargetJob.result.headers.get("location"), "/github?mutation=failed&mutationKind=job&mutationTarget=job");
    assert.match(invalidTargetJob.stderrLines[0] ?? "", /"cause":"invalid_target"/u);

    const invalidGuardWorkflow = await withMockedControlApi(
        () => workflowOkResponse(),
        () =>
            workflowRoute.POST(
                formRequest(`/api/github/workflows/${WORKFLOW_ID}`, {
                    workflowId: WORKFLOW_ID,
                    enabled: "false",
                    expectedState: "not-a-valid-state",
                    returnTo: "/github?state=disabled"
                }),
                { params: Promise.resolve({ workflowId: WORKFLOW_ID }) }
            )
    );
    assert.equal(invalidGuardWorkflow.sent.length, 0);
    assert.equal(
        invalidGuardWorkflow.result.headers.get("location"),
        `/github?state=disabled&mutation=failed&mutationKind=workflow&mutationTarget=${WORKFLOW_ID}`
    );
    assert.match(invalidGuardWorkflow.stderrLines[0] ?? "", /"cause":"invalid_fields"/u);

    const unconfiguredJob = await withMockedControlApi(
        () => jobOkResponse(),
        () =>
            jobRoute.POST(
                formRequest(`/api/github/jobs/${JOB_ID}`, {
                    jobId: JOB_ID,
                    enabled: "false",
                    expectedRevision: REVISION,
                    returnTo: "/github"
                }),
                { params: Promise.resolve({ jobId: JOB_ID }) }
            ),
        { omitToken: true }
    );
    assert.equal(unconfiguredJob.sent.length, 0);
    assert.equal(
        unconfiguredJob.result.headers.get("location"),
        `/github?mutation=unavailable&mutationKind=job&mutationTarget=${encodeURIComponent(JOB_ID)}`
    );
    assert.match(unconfiguredJob.stderrLines[0] ?? "", /"cause":"control_api_unconfigured"/u);
});

test("GitHub enablement routes map Runtime error responses to bounded GitHub outcomes", async () => {
    const cases: Array<{ respond: () => Response | Promise<Response>; expectedOutcome: string }> = [
        {
            respond: () => Response.json({ ok: false, error: { code: "conflict", message: "stale" } }, { status: 409 }),
            expectedOutcome: "conflict"
        },
        {
            respond: () => Response.json({ ok: false, error: { code: "unavailable", message: "down" } }, { status: 503 }),
            expectedOutcome: "unavailable"
        },
        {
            respond: () => Response.json({ ok: false, error: { code: "unauthorized", message: "denied" } }, { status: 403 }),
            expectedOutcome: "forbidden"
        },
        {
            respond: () => {
                throw new Error("ECONNREFUSED");
            },
            expectedOutcome: "unavailable"
        },
        {
            respond: () => Response.json({ ok: false, error: { code: "bad_request", message: "invalid" } }, { status: 400 }),
            expectedOutcome: "failed"
        }
    ];

    for (const testCase of cases) {
        const run = await withMockedControlApi(testCase.respond, () =>
            workflowRoute.POST(
                formRequest(`/api/github/workflows/${WORKFLOW_ID}`, {
                    workflowId: WORKFLOW_ID,
                    enabled: "false",
                    expectedState: "active",
                    returnTo: "/github"
                }),
                { params: Promise.resolve({ workflowId: WORKFLOW_ID }) }
            )
        );
        assert.equal(run.result.status, 303);
        assert.equal(
            run.result.headers.get("location"),
            `/github?mutation=${testCase.expectedOutcome}&mutationKind=workflow&mutationTarget=${WORKFLOW_ID}`
        );
        assert.equal(run.stderrLines.length, 1);
    }
});
