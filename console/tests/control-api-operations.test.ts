import assert from "node:assert/strict";
import test from "node:test";

import {
    CHANGE_ATTRIBUTION_REPORT_SCHEMA,
    EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
    emptyChangeAttributionScopeCounts
} from "@simulatorlife/autodev-core";
import { DIAGNOSTICS_SESSION_ID, fleetScanResponse, hookDenialsResponse, sessionDiagnosticsReport } from "../e2e/session-diagnostics-fixture.ts";
import {
    beginChatgptConversationVerification,
    changeExternalWorkspaceAdmission,
    fetchChangeAttribution,
    fetchExternalWorkspaceAdmissions,
    fetchChatgptConversationLookup,
    fetchDelegatedTaskLookup,
    fetchFleetSessionScan,
    fetchHookDenials,
    fetchRecoveryDiagnostics,
    fetchSessionDiagnostics,
    fetchWorkspaces,
    updateWorkspaceCatalogEntry
} from "../src/lib/server/control-api.ts";

const CONFIG = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "control-api-operations-test-token"
};

type CapturedRequest = {
    readonly request: Request;
};

function stubbedFetch(body: unknown, status = 200): { readonly fetchImpl: typeof fetch; readonly requests: CapturedRequest[] } {
    const requests: CapturedRequest[] = [];
    return {
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            requests.push({ request });
            return Response.json(body, { status });
        }) as typeof fetch,
        requests
    };
}

function incurSuccess(data: unknown): Record<string, unknown> {
    return { ok: true, data, meta: { operation: "test" } };
}

test("external workspace admissions use the generated list, admit and revoke operations", async () => {
    const admissions = {
        schema: EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID,
        revision: "a".repeat(64),
        bindings: [],
        pending: []
    };

    const listFetch = stubbedFetch(incurSuccess(admissions));
    const listed = await fetchExternalWorkspaceAdmissions(CONFIG, { fetchImpl: listFetch.fetchImpl });
    assert.equal(listed.kind, "ok");
    assert.deepEqual(listed, { kind: "ok", data: admissions });
    const listRequest = listFetch.requests[0]!.request;
    assert.equal(new URL(listRequest.url).pathname, "/control/operations/list-external-workspace-admissions");
    assert.equal(listRequest.method, "GET");

    const admitFetch = stubbedFetch(incurSuccess(admissions));
    const admitted = await changeExternalWorkspaceAdmission(
        {
            action: "admit",
            expectedRevision: admissions.revision,
            conversationKey: "0123456789abcdef01234567",
            role: "orchestrator",
            workspace: "/Users/operator/Projects/other-repo",
            rebind: true
        },
        CONFIG,
        { fetchImpl: admitFetch.fetchImpl }
    );
    assert.equal(admitted.kind, "ok");
    const admitRequest = admitFetch.requests[0]!.request;
    assert.equal(new URL(admitRequest.url).pathname, "/control/operations/admit-external-workspace");
    assert.equal(admitRequest.method, "POST");
    assert.deepEqual(JSON.parse(await admitRequest.clone().text()), {
        expectedRevision: admissions.revision,
        conversationKey: "0123456789abcdef01234567",
        role: "orchestrator",
        workspace: "/Users/operator/Projects/other-repo",
        rebind: true
    });

    const revokeFetch = stubbedFetch(incurSuccess(admissions));
    const revoked = await changeExternalWorkspaceAdmission(
        {
            action: "revoke",
            expectedRevision: admissions.revision,
            conversationKey: "0123456789abcdef01234567",
            role: "orchestrator"
        },
        CONFIG,
        { fetchImpl: revokeFetch.fetchImpl }
    );
    assert.equal(revoked.kind, "ok");
    const revokeRequest = revokeFetch.requests[0]!.request;
    assert.equal(new URL(revokeRequest.url).pathname, "/control/operations/revoke-external-workspace");
    assert.equal(revokeRequest.method, "POST");
    assert.deepEqual(JSON.parse(await revokeRequest.clone().text()), {
        expectedRevision: admissions.revision,
        conversationKey: "0123456789abcdef01234567",
        role: "orchestrator"
    });
});

test("workspace catalog reads and writes use their generated Incur operations", async () => {
    const workspaceId = "SimulatorLife/AutoDev";
    const catalog = {
        schema: "autodev-control-workspaces-v3",
        source: "config/workspaces.json",
        readOnly: true,
        catalogStatus: "valid",
        revision: "a".repeat(64),
        totalWorkspaces: 1,
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "a".repeat(64),
                observedGeneration: "a".repeat(64),
                lastApplyAt: "2026-10-07T00:00:00Z",
                lastObservationAt: "2026-10-07T00:00:05Z",
                lastError: null,
                explanation: "The canonical catalog matches the desired state."
            },
            history: []
        },
        workspaces: [
            {
                id: workspaceId,
                baseBranch: "main",
                enabled: true,
                agentRoles: null,
                configuration: { status: "configured" },
                runtime: { status: "not-observed" }
            }
        ]
    };
    const listFetch = stubbedFetch(incurSuccess(catalog));
    const listed = await fetchWorkspaces(CONFIG, { fetchImpl: listFetch.fetchImpl });
    assert.deepEqual(listed, { kind: "ok", data: catalog });
    const listRequest = listFetch.requests[0]!.request;
    assert.equal(new URL(listRequest.url).pathname, "/control/operations/list-workspace-catalog");
    assert.equal(listRequest.method, "GET");

    const updateRequest = {
        workspaceId,
        expectedRevision: catalog.revision,
        enabled: false,
        baseBranch: "release",
        agentRoles: ["worker", "reviewer"]
    };
    const updateResponse = {
        schema: "autodev-control-workspace-patch-v2",
        id: workspaceId,
        revision: "b".repeat(64),
        changed: true,
        workspace: {
            id: workspaceId,
            baseBranch: "release",
            enabled: false,
            agentRoles: ["worker", "reviewer"],
            configuration: { status: "configured" },
            runtime: { status: "not-observed" }
        },
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "b".repeat(64),
                observedGeneration: "b".repeat(64),
                lastApplyAt: "2026-10-07T00:00:00Z",
                lastObservationAt: "2026-10-07T00:00:05Z",
                lastError: null,
                explanation: "The canonical catalog matches the desired state."
            },
            history: []
        },
        diff: {
            summary: "Canonical workspace configuration changed: base branch.",
            identifier: "b".repeat(64)
        }
    };
    const updateFetch = stubbedFetch(incurSuccess(updateResponse));
    const updated = await updateWorkspaceCatalogEntry(updateRequest, CONFIG, { fetchImpl: updateFetch.fetchImpl });
    assert.deepEqual(updated, { kind: "ok", data: updateResponse });
    const update = updateFetch.requests[0]!.request;
    assert.equal(new URL(update.url).pathname, "/control/operations/update-workspace-catalog-entry");
    assert.equal(update.method, "PATCH");
    assert.deepEqual(await update.clone().json(), updateRequest);

    const failedUpdate = stubbedFetch(
        { ok: false, error: { code: "autodev_control_workspace_revision_conflict", message: "The catalog changed." } },
        409
    );
    const conflict = await updateWorkspaceCatalogEntry(updateRequest, CONFIG, {
        fetchImpl: failedUpdate.fetchImpl,
        maxRetries: 3
    });
    assert.equal(conflict.kind, "http-error");
    assert.equal(failedUpdate.requests.length, 1, "a workspace mutation is never retried");
    const failedRequest = failedUpdate.requests[0]!.request;
    assert.equal(failedRequest.method, "PATCH");

    for (const request of [listRequest, update, failedRequest]) {
        assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
        assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
        assert.equal(request.headers.get("accept"), "application/json");
        assert.equal(request.cache, "no-store");
    }
});

test("diagnostics reads use generated Incur paths and defer defaults to the Runtime schema", async () => {
    const scanFetch = stubbedFetch(incurSuccess(fleetScanResponse()));
    const scan = await fetchFleetSessionScan(3, CONFIG, { fetchImpl: scanFetch.fetchImpl });
    assert.equal(scan.kind, "ok");
    assert.equal(scanFetch.requests.length, 1);
    const scanRequest = scanFetch.requests[0]!.request;
    const scanUrl = new URL(scanRequest.url);
    assert.equal(scanUrl.pathname, "/control/operations/get-recent-session-scan");
    assert.equal(scanUrl.searchParams.get("limit"), "3");

    const hookFetch = stubbedFetch(incurSuccess(hookDenialsResponse()));
    const hooks = await fetchHookDenials(4, CONFIG, { fetchImpl: hookFetch.fetchImpl });
    assert.equal(hooks.kind, "ok");
    const hookRequest = hookFetch.requests[0]!.request;
    const hookUrl = new URL(hookRequest.url);
    assert.equal(hookUrl.pathname, "/control/operations/list-hook-denials");
    assert.equal(hookUrl.searchParams.get("sinceDays"), "4");

    const diagnosticsFetch = stubbedFetch(incurSuccess(sessionDiagnosticsReport()));
    const diagnostics = await fetchSessionDiagnostics(
        DIAGNOSTICS_SESSION_ID,
        { includeEfficiency: true, includeEvents: true, taskScope: "task-123" },
        CONFIG,
        { fetchImpl: diagnosticsFetch.fetchImpl }
    );
    assert.equal(diagnostics.kind, "ok");
    const diagnosticsRequest = diagnosticsFetch.requests[0]!.request;
    const diagnosticsUrl = new URL(diagnosticsRequest.url);
    assert.equal(diagnosticsUrl.pathname, "/control/operations/get-session-diagnostics");
    assert.equal(diagnosticsUrl.searchParams.get("sessionId"), DIAGNOSTICS_SESSION_ID);
    assert.equal(diagnosticsUrl.searchParams.get("includeEfficiency"), "true");
    assert.equal(diagnosticsUrl.searchParams.get("includeFailures"), null);
    assert.equal(diagnosticsUrl.searchParams.get("allFailures"), null);
    assert.equal(diagnosticsUrl.searchParams.get("includeItems"), null);
    assert.equal(diagnosticsUrl.searchParams.get("itemsLimit"), null);
    assert.equal(diagnosticsUrl.searchParams.get("itemsOffset"), null);
    assert.equal(diagnosticsUrl.searchParams.get("includeEvents"), "true");
    assert.equal(diagnosticsUrl.searchParams.get("eventsLimit"), null);
    assert.equal(diagnosticsUrl.searchParams.get("eventsOffset"), null);
    assert.equal(diagnosticsUrl.searchParams.get("changesLimit"), null);
    assert.equal(diagnosticsUrl.searchParams.get("changesOffset"), null);
    assert.equal(diagnosticsUrl.searchParams.get("taskScope"), "task-123");
    assert.equal(diagnosticsUrl.searchParams.get("offline"), null);

    const recoveryReport = {
        summary: { totalCoordinators: 0, blockedCoordinators: 0, totalCommandLeases: 0, blockedCommandLeases: 0 },
        xacpxCoordinators: [],
        commandLeases: [],
        specializedTurns: { status: "not_initialized", reservations: [] }
    };
    const recoveryFetch = stubbedFetch(incurSuccess(recoveryReport));
    const recovery = await fetchRecoveryDiagnostics(CONFIG, { fetchImpl: recoveryFetch.fetchImpl });
    assert.equal(recovery.kind, "ok");
    const recoveryUrl = new URL(recoveryFetch.requests[0]!.request.url);
    assert.equal(recoveryUrl.pathname, "/control/operations/get-recovery-diagnostics");
    assert.equal(recoveryUrl.searchParams.get("dirtyOnly"), "true");

    const taskFetch = stubbedFetch(incurSuccess({ status: "unresolved" }));
    const task = await fetchDelegatedTaskLookup("task-fc1d24ba-803", CONFIG, { fetchImpl: taskFetch.fetchImpl });
    assert.equal(task.kind, "ok");
    const taskUrl = new URL(taskFetch.requests[0]!.request.url);
    assert.equal(taskUrl.pathname, "/control/operations/get-delegated-task-lookup");
    assert.equal(taskUrl.searchParams.get("taskId"), "task-fc1d24ba-803");

    const conversationId = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const chatgptFetch = stubbedFetch(incurSuccess({ status: "unresolved" }));
    const chatgpt = await fetchChatgptConversationLookup(conversationId, CONFIG, { fetchImpl: chatgptFetch.fetchImpl });
    assert.equal(chatgpt.kind, "ok");
    const chatgptUrl = new URL(chatgptFetch.requests[0]!.request.url);
    assert.equal(chatgptUrl.pathname, "/control/operations/get-chatgpt-conversation-lookup");
    assert.equal(chatgptUrl.searchParams.get("conversationId"), conversationId);

    const verificationData = {
        mode: "manual",
        verificationId: "b7c3a71e-19c5-4fc7-97d2-df1fd193149c",
        browserConversationId: conversationId,
        challenge: "challenge-0123456789abcdef",
        expiresAt: "2026-12-10T12:30:00.000Z",
        prompt: "[AutoDev session verification] challenge-0123456789abcdef"
    };
    const verificationFetch = stubbedFetch(incurSuccess(verificationData));
    const verification = await beginChatgptConversationVerification(conversationId, CONFIG, { fetchImpl: verificationFetch.fetchImpl });
    assert.deepEqual(verification, { kind: "ok", data: verificationData });
    const verificationRequest = verificationFetch.requests[0]!.request;
    assert.equal(new URL(verificationRequest.url).pathname, "/control/operations/begin-chatgpt-conversation-verification");
    assert.equal(verificationRequest.method, "POST");
    assert.deepEqual(await verificationRequest.clone().json(), { conversationId });

    const attributionReport = {
        schema: CHANGE_ATTRIBUTION_REPORT_SCHEMA,
        coverage: {
            status: "observed",
            capturedPaths: [],
            gaps: [],
            observedAt: "2026-12-10T12:00:00.000Z",
            truncated: false
        },
        direct: emptyChangeAttributionScopeCounts(),
        inclusive: emptyChangeAttributionScopeCounts(),
        delegated: emptyChangeAttributionScopeCounts(),
        eventsPage: { items: [], total: 0, offset: 0, limit: 50, hasMore: false }
    };
    const attributionFetch = stubbedFetch(incurSuccess(attributionReport));
    const attribution = await fetchChangeAttribution(
        { workspace: ["Alpha", "Beta"], role: "worker", since: "2026-12-08", until: "2026-12-08" },
        CONFIG,
        { fetchImpl: attributionFetch.fetchImpl }
    );
    assert.equal(attribution.kind, "ok");
    const attributionUrl = new URL(attributionFetch.requests[0]!.request.url);
    assert.equal(attributionUrl.pathname, "/control/operations/get-change-attribution");
    assert.equal(attributionUrl.searchParams.get("workspace"), "Alpha,Beta");
    assert.equal(attributionUrl.searchParams.get("role"), "worker");
    assert.equal(attributionUrl.searchParams.get("since"), "2026-12-08");
    assert.equal(attributionUrl.searchParams.get("until"), "2026-12-08");

    for (const { request } of [
        ...scanFetch.requests,
        ...hookFetch.requests,
        ...diagnosticsFetch.requests,
        ...recoveryFetch.requests,
        ...taskFetch.requests,
        ...chatgptFetch.requests,
        ...attributionFetch.requests
    ]) {
        assert.equal(request.method, "GET");
        assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
        assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
        assert.equal(request.headers.get("accept"), "application/json");
        assert.equal(request.cache, "no-store");
    }
    assert.equal(verificationRequest.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(verificationRequest.headers.get("x-autodev-actor"), "autodev-local");
    assert.equal(verificationRequest.headers.get("accept"), "application/json");
    assert.equal(verificationRequest.cache, "no-store");
});

test("session diagnostics omit unset options so Incur applies its canonical defaults", async () => {
    const diagnosticsFetch = stubbedFetch(incurSuccess(sessionDiagnosticsReport()));
    const result = await fetchSessionDiagnostics(DIAGNOSTICS_SESSION_ID, {}, CONFIG, { fetchImpl: diagnosticsFetch.fetchImpl });
    assert.equal(result.kind, "ok");
    const request = diagnosticsFetch.requests[0]!.request;
    const query = new URL(request.url).searchParams;
    assert.equal(query.get("sessionId"), DIAGNOSTICS_SESSION_ID);
    assert.equal(query.has("includeEfficiency"), false);
    assert.equal(query.has("itemsLimit"), false);
    assert.equal(query.has("offline"), false);
});

test("Incur operation errors retain Control API error classification and are not retried", async () => {
    const failed = stubbedFetch({ ok: false, error: { code: "autodev_control_api_forbidden", message: "An operator role is required." } }, 403);
    const result = await fetchHookDenials(7, CONFIG, { fetchImpl: failed.fetchImpl, maxRetries: 3 });
    assert.deepEqual(result, {
        kind: "unauthorized",
        status: 403,
        code: "autodev_control_api_forbidden",
        message: "An operator role is required."
    });
    assert.equal(failed.requests.length, 1);
});

test("Incur operation requests follow caller cancellation through the shared deadline policy", async () => {
    const caller = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        upstreamSignal = request.signal;
        markStarted();
        return new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
        });
    }) as typeof fetch;

    const pending = fetchFleetSessionScan(3, CONFIG, {
        fetchImpl,
        signal: caller.signal,
        timeoutMs: 60_000,
        maxRetries: 0
    });
    await started;
    caller.abort();
    const result = await pending;

    assert.equal(upstreamSignal?.aborted, true);
    assert.equal(result.kind, "unreachable");
    assert.ok(result.kind === "unreachable" && result.timedOut !== true, "caller cancellation is not classified as the Console deadline");
});
