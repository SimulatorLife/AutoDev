import assert from "node:assert/strict";
import test from "node:test";

import {
    CHANGE_ATTRIBUTION_REPORT_SCHEMA,
    CHATGPT_GOALS_SCHEMA_ID,
    CONTROL_API_AGENTS_SCHEMA_ID,
    CONTROL_API_HOOKS_SCHEMA_ID,
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME,
    CONTROL_API_MCP_SERVER_PATCH_SCHEMA_ID,
    CONTROL_API_MCPS_SCHEMA_ID,
    CONTROL_API_PERMISSIONS_OPERATION_NAME,
    CONTROL_API_PERMISSIONS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
    CONTROL_API_TOOLS_OPERATION_NAME,
    CONTROL_API_TOOLS_SCHEMA_ID,
    emptyChangeAttributionScopeCounts,
    EXTERNAL_WORKSPACE_ADMISSION_SCHEMA_ID
} from "@simulatorlife/autodev-core";

import { DIAGNOSTICS_SESSION_ID, fleetScanResponse, hookDenialsResponse, sessionDiagnosticsReport } from "../e2e/session-diagnostics-fixture.ts";
import {
    beginChatgptConversationVerification,
    changeExternalWorkspaceAdmission,
    type ChatgptGoalOperationMutation,
    fetchAgents,
    fetchChangeAttribution,
    fetchChatgptConversationLookup,
    fetchChatgptGoals,
    fetchDelegatedTaskLookup,
    fetchExternalWorkspaceAdmissions,
    fetchFleetSessionScan,
    fetchGithubWorkflows,
    fetchHookDenials,
    fetchHooks,
    fetchMcps,
    fetchPermissions,
    fetchPlaytestingActiveRuns,
    fetchPlaytestingCapabilities,
    fetchRecoveryDiagnostics,
    fetchSessionDiagnostics,
    fetchTools,
    fetchWorkspaces,
    patchGithubManagedJobEnablement,
    patchGithubWorkflowEnablement,
    patchMcpServer,
    updateChatgptGoal,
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

const GOAL_RECORD_KEY = "a".repeat(64);

test("Agents catalog reads the generated Incur operation", async () => {
    const agents = {
        schema: CONTROL_API_AGENTS_SCHEMA_ID,
        source: "execution-contract",
        readOnly: false,
        executionContractObserved: true,
        totalAgents: 0,
        agents: []
    };
    const agentsFetch = stubbedFetch(incurSuccess(agents));
    const fetched = await fetchAgents(CONFIG, { fetchImpl: agentsFetch.fetchImpl });
    assert.deepEqual(fetched, { kind: "ok", data: agents });
    assert.equal(agentsFetch.requests.length, 1);
    const request = agentsFetch.requests[0]!.request;
    assert.equal(new URL(request.url).pathname, "/control/operations/get-agents");
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
});

test("Playtesting capability and active-run reads use generated Incur operations", async () => {
    const unavailable = {
        status: "unavailable",
        reasons: [{ code: "launch-sandbox-unavailable", label: "Not available yet", message: "No sandbox.", severity: "unavailable" }]
    };
    const capabilities = {
        schema: CONTROL_API_PLAYTESTING_CAPABILITIES_SCHEMA_ID,
        workspaceId: "owner/game",
        workspaceCatalog: "valid",
        workspaceEnabled: true,
        operatorActionsAvailable: true,
        grantStore: "available",
        grant: null,
        readiness: unavailable,
        launchSources: { commit: unavailable, "working-tree": unavailable, url: unavailable },
        runPreflight: "required-at-start",
        capabilityRevision: "c".repeat(64)
    };
    const capabilitiesFetch = stubbedFetch(incurSuccess(capabilities));
    const fetchedCapabilities = await fetchPlaytestingCapabilities("owner/game", CONFIG, { fetchImpl: capabilitiesFetch.fetchImpl });
    assert.deepEqual(fetchedCapabilities, { kind: "ok", data: capabilities });
    const capabilitiesRequest = capabilitiesFetch.requests[0]!.request;
    assert.equal(new URL(capabilitiesRequest.url).pathname, "/control/operations/playtesting/capabilities");
    assert.equal(capabilitiesRequest.method, "POST");
    assert.deepEqual(await capabilitiesRequest.json(), { workspaceId: "owner/game" });
    assert.equal(capabilitiesRequest.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(capabilitiesRequest.headers.get("x-autodev-actor"), "autodev-local");
    assert.equal(capabilitiesRequest.cache, "no-store");

    const activeRunsFetch = stubbedFetch(incurSuccess({ runs: [] }));
    const fetchedActiveRuns = await fetchPlaytestingActiveRuns("owner/game", CONFIG, { fetchImpl: activeRunsFetch.fetchImpl });
    assert.deepEqual(fetchedActiveRuns, { kind: "ok", data: { runs: [] } });
    const activeRunsRequest = activeRunsFetch.requests[0]!.request;
    assert.equal(new URL(activeRunsRequest.url).pathname, "/control/operations/playtesting/activeRuns");
    assert.equal(activeRunsRequest.method, "POST");
    assert.deepEqual(await activeRunsRequest.json(), { workspaceId: "owner/game" });
    assert.equal(activeRunsRequest.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(activeRunsRequest.headers.get("x-autodev-actor"), "autodev-local");
    assert.equal(activeRunsRequest.cache, "no-store");

    const wrongWorkspaceFetch = stubbedFetch(incurSuccess({ ...capabilities, workspaceId: "other/game" }));
    const wrongWorkspace = await fetchPlaytestingCapabilities("owner/game", CONFIG, { fetchImpl: wrongWorkspaceFetch.fetchImpl });
    assert.equal(wrongWorkspace.kind, "invalid-response");
    assert.equal(wrongWorkspace.code, "autodev_control_playtesting_invalid_response");

    const invalidWorkspaceFetch = stubbedFetch(incurSuccess({ runs: [] }));
    const invalidWorkspace = await fetchPlaytestingActiveRuns("invalid", CONFIG, { fetchImpl: invalidWorkspaceFetch.fetchImpl });
    assert.equal(invalidWorkspace.kind, "invalid-response");
    assert.equal(invalidWorkspaceFetch.requests.length, 0);
});

test("Permissions reads the generated Incur operation", async () => {
    const permissions = {
        schema: CONTROL_API_PERMISSIONS_SCHEMA_ID,
        source: ".rulesync/permissions.jsonc",
        readOnly: true,
        executionContractObserved: true,
        revision: null,
        sourceText: null,
        policy: null,
        policyStatus: "unavailable",
        policyReason: "Permission policy source is unavailable.",
        applied: null,
        appliedSource: "/tmp/codex/config.toml",
        rolePermissions: {}
    };
    const permissionsFetch = stubbedFetch(incurSuccess(permissions));
    const fetched = await fetchPermissions(CONFIG, { fetchImpl: permissionsFetch.fetchImpl });
    assert.deepEqual(fetched, { kind: "ok", data: permissions });
    assert.equal(permissionsFetch.requests.length, 1);
    const request = permissionsFetch.requests[0]!.request;
    assert.equal(new URL(request.url).pathname, `/control/operations/${CONTROL_API_PERMISSIONS_OPERATION_NAME}`);
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
});

test("Hooks declaration reads the generated Incur operation", async () => {
    const hooks = {
        schema: CONTROL_API_HOOKS_SCHEMA_ID,
        source: ".rulesync/hooks.jsonc",
        readOnly: true,
        valid: true,
        issues: [],
        revision: "a".repeat(64),
        sourceText: "",
        target: "codexcli",
        events: []
    };
    const hooksFetch = stubbedFetch(incurSuccess(hooks));
    const fetched = await fetchHooks(CONFIG, { fetchImpl: hooksFetch.fetchImpl });
    assert.deepEqual(fetched, { kind: "ok", data: hooks });
    assert.equal(hooksFetch.requests.length, 1);
    const request = hooksFetch.requests[0]!.request;
    assert.equal(new URL(request.url).pathname, "/control/operations/get-hooks");
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
});

test("MCP catalog reads the generated Incur operation", async () => {
    const catalog = {
        schema: CONTROL_API_MCPS_SCHEMA_ID,
        source: ".rulesync/mcp.jsonc",
        revision: null,
        readOnly: false,
        valid: true,
        issues: [],
        servers: [],
        gateway: {
            label: "AutoDev MCP Gateway",
            installed: false,
            ready: false,
            port: null,
            readinessUrl: null,
            generation: null,
            workspace: null,
            role: "",
            roles: [],
            surfaceUrl: null,
            reviewed: {},
            grants: {},
            error: null
        }
    };
    const catalogFetch = stubbedFetch(incurSuccess(catalog));
    const fetched = await fetchMcps(CONFIG, { fetchImpl: catalogFetch.fetchImpl });
    assert.deepEqual(fetched, { kind: "ok", data: catalog });
    assert.equal(catalogFetch.requests.length, 1);
    const request = catalogFetch.requests[0]!.request;
    assert.equal(new URL(request.url).pathname, `/control/operations/${CONTROL_API_MCP_CATALOG_OPERATION_NAME}`);
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
});

test("MCP server mutation uses the generated Incur operation", async () => {
    const mutation = {
        schema: CONTROL_API_MCP_SERVER_PATCH_SCHEMA_ID,
        name: "openaiDeveloperDocs",
        target: "codexcli",
        revision: "b".repeat(64),
        changed: true,
        launch: {
            name: "openaiDeveloperDocs",
            command: null,
            args: [],
            cwd: null,
            url: "https://changed.example.test/mcp",
            bearerTokenEnvVar: null,
            httpHeaderNames: []
        },
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "b".repeat(64),
                observedGeneration: "b".repeat(64),
                lastApplyAt: null,
                lastObservationAt: "2026-12-11T12:00:00.000Z",
                lastError: null,
                explanation: "The declared and applied MCP configurations agree."
            },
            history: []
        }
    };
    const mutationFetch = stubbedFetch(incurSuccess(mutation));
    const payload = {
        expectedRevision: "a".repeat(64),
        launch: { url: "https://changed.example.test/mcp" }
    };
    const fetched = await patchMcpServer("openaiDeveloperDocs", payload, CONFIG, { fetchImpl: mutationFetch.fetchImpl });
    assert.deepEqual(fetched, { kind: "ok", data: mutation });
    assert.equal(mutationFetch.requests.length, 1);
    const request = mutationFetch.requests[0]!.request;
    assert.equal(new URL(request.url).pathname, `/control/operations/${CONTROL_API_MCP_SERVER_PATCH_OPERATION_NAME}`);
    assert.equal(request.method, "PATCH");
    assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
    assert.deepEqual(await request.json(), { name: "openaiDeveloperDocs", ...payload });
});

test("Tools catalog reads the generated Incur operation", async () => {
    const catalog = {
        schema: CONTROL_API_TOOLS_SCHEMA_ID,
        source: ".rulesync/mcp.jsonc",
        readOnly: true,
        coverage: "complete",
        validity: "valid",
        executionContractObserved: true,
        totalTools: 0,
        tools: [],
        usageLink: "/usage"
    };
    const catalogFetch = stubbedFetch(incurSuccess(catalog));
    const fetched = await fetchTools(CONFIG, { fetchImpl: catalogFetch.fetchImpl });
    assert.deepEqual(fetched, { kind: "ok", data: catalog });
    assert.equal(catalogFetch.requests.length, 1);
    const request = catalogFetch.requests[0]!.request;
    assert.equal(new URL(request.url).pathname, `/control/operations/${CONTROL_API_TOOLS_OPERATION_NAME}`);
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
    assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
});

// Every global ChatGPT goal mutation, with the generated operation it must
// reach. The Console owns the mapping from an operator action to an Incur
// operation path, so the table is the contract: a renamed operation, a
// changed method or a dropped field fails here rather than in the Runtime
// that the Console is supposed to be calling.
const GOAL_MUTATION_CASES: readonly {
    readonly expectedPath: string;
    readonly mutation: ChatgptGoalOperationMutation;
}[] = [
    {
        expectedPath: "/control/operations/pause-chatgpt-goal",
        mutation: {
            action: "pause",
            body: { recordKey: GOAL_RECORD_KEY, expectedRevision: 3, reason: "Operator check" }
        }
    },
    {
        expectedPath: "/control/operations/resume-chatgpt-goal",
        mutation: {
            action: "resume",
            body: { recordKey: GOAL_RECORD_KEY, expectedRevision: 4, reason: "Settled work verified" }
        }
    },
    {
        expectedPath: "/control/operations/cancel-chatgpt-goal",
        mutation: {
            action: "cancel",
            body: { recordKey: GOAL_RECORD_KEY, expectedRevision: 5, reason: "Operator cancelled" }
        }
    },
    {
        expectedPath: "/control/operations/archive-chatgpt-goal",
        mutation: {
            action: "clear",
            body: { recordKey: GOAL_RECORD_KEY, expectedRevision: 6, reason: "Settlement verified" }
        }
    },
    {
        expectedPath: "/control/operations/reconcile-chatgpt-goal",
        mutation: {
            action: "reconcile_ambiguous",
            body: {
                recordKey: GOAL_RECORD_KEY,
                expectedRevision: 7,
                dispatchId: "b7c3a71e-19c5-4fc7-97d2-df1fd193149c",
                outcome: "acknowledged",
                reason: "Dispatch was delivered"
            }
        }
    }
];

test("global ChatGPT goal controls read the generated status operation", async () => {
    const status = {
        schema: CHATGPT_GOALS_SCHEMA_ID,
        observedAt: "2026-12-01T09:00:00.000Z",
        automaticContinuationTransport: "unqualified",
        userConfirmedContinuationTransport: "configured",
        userConfirmedContinuationRoles: ["orchestrator"],
        diagnosticProbes: [],
        browserTabs: [],
        goals: []
    };
    const statusFetch = stubbedFetch(incurSuccess(status));
    const fetched = await fetchChatgptGoals(CONFIG, { fetchImpl: statusFetch.fetchImpl });
    assert.deepEqual(fetched, { kind: "ok", data: status });
    const statusRequest = statusFetch.requests[0]!.request;
    assert.equal(new URL(statusRequest.url).pathname, "/control/operations/get-chatgpt-goal-status");
    assert.equal(statusRequest.method, "GET");
});

test("global ChatGPT goal mutations use their generated operations", async () => {
    const status = {
        schema: CHATGPT_GOALS_SCHEMA_ID,
        observedAt: "2026-12-01T09:00:00.000Z",
        automaticContinuationTransport: "unqualified",
        userConfirmedContinuationTransport: "configured",
        userConfirmedContinuationRoles: ["orchestrator"],
        diagnosticProbes: [],
        browserTabs: [],
        goals: []
    };
    for (const { expectedPath, mutation } of GOAL_MUTATION_CASES) {
        const mutationFetch = stubbedFetch(incurSuccess(status));
        const updated = await updateChatgptGoal(mutation, CONFIG, { fetchImpl: mutationFetch.fetchImpl });
        assert.deepEqual(updated, { kind: "ok", data: status });
        assert.equal(mutationFetch.requests.length, 1);
        const request = mutationFetch.requests[0]!.request;
        assert.equal(new URL(request.url).pathname, expectedPath);
        assert.equal(request.method, "POST");
        assert.deepEqual(await request.clone().json(), mutation.body);
        assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
        assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
        assert.equal(request.headers.get("accept"), "application/json");
        assert.equal(request.cache, "no-store");
    }

    const failedFetch = stubbedFetch({ ok: false, error: { code: "autodev_chatgpt_goal_conflict", message: "The goal changed." } }, 409);
    const conflict = await updateChatgptGoal(GOAL_MUTATION_CASES[0]!.mutation, CONFIG, { fetchImpl: failedFetch.fetchImpl, maxRetries: 3 });
    assert.equal(conflict.kind, "http-error");
    assert.equal(failedFetch.requests.length, 1, "goal mutations are never retried");
});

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
        schema: "autodev-control-workspaces-v4",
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
        ],
        observedProjectCatalog: {
            readOnly: true,
            status: "available",
            projects: [
                {
                    projectId: "project_0123456789abcdef",
                    repositoryIds: ["SimulatorLife/AutoDev"],
                    checkouts: [
                        {
                            checkoutId: "checkout_0123456789abcdef",
                            checkoutRoot: "/Users/example/AutoDev",
                            branch: "main",
                            identityKind: "git"
                        }
                    ]
                }
            ]
        }
    };
    const listFetch = stubbedFetch(incurSuccess(catalog));
    const listed = await fetchWorkspaces(CONFIG, { fetchImpl: listFetch.fetchImpl });
    assert.deepEqual(listed, { kind: "ok", data: catalog });
    const listRequest = listFetch.requests[0]!.request;
    assert.equal(new URL(listRequest.url).pathname, "/control/operations/list-workspace-catalog");
    assert.equal(listRequest.method, "GET");

    const invalidWorkspaces = await fetchWorkspaces(CONFIG, {
        fetchImpl: stubbedFetch(incurSuccess({ ...catalog, schema: "wrong-schema" })).fetchImpl
    });
    assert.equal(invalidWorkspaces.kind, "invalid-response");

    const invalidGoalMutation = await updateChatgptGoal(GOAL_MUTATION_CASES[0]!.mutation, CONFIG, {
        fetchImpl: stubbedFetch(incurSuccess({ schema: "wrong-schema", goals: [] })).fetchImpl
    });
    assert.equal(invalidGoalMutation.kind, "invalid-response");

    const invalidAdmissionMutation = await changeExternalWorkspaceAdmission(
        {
            action: "revoke",
            expectedRevision: "a".repeat(64),
            conversationKey: "0123456789abcdef01234567",
            role: "orchestrator"
        },
        CONFIG,
        { fetchImpl: stubbedFetch(incurSuccess({ schema: "wrong-schema" })).fetchImpl }
    );
    assert.equal(invalidAdmissionMutation.kind, "invalid-response");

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

    const invalidScanFetch = stubbedFetch(incurSuccess({ schema: "incompatible" }));
    const invalidScan = await fetchFleetSessionScan(3, CONFIG, { fetchImpl: invalidScanFetch.fetchImpl });
    assert.equal(invalidScan.kind, "invalid-response");
    assert.equal(invalidScan.code, "autodev_control_api_invalid_fleet_scan_response");
    assert.match(invalidScan.message, /v2 fleet-scan contract/u);

    const hookFetch = stubbedFetch(incurSuccess(hookDenialsResponse()));
    const hooks = await fetchHookDenials(4, CONFIG, { fetchImpl: hookFetch.fetchImpl });
    assert.equal(hooks.kind, "ok");
    const hookRequest = hookFetch.requests[0]!.request;
    const hookUrl = new URL(hookRequest.url);
    assert.equal(hookUrl.pathname, "/control/operations/list-hook-denials");
    assert.equal(hookUrl.searchParams.get("sinceDays"), "4");

    const invalidHookFetch = stubbedFetch(incurSuccess({ schema: "incompatible", summary: {} }));
    const invalidHooks = await fetchHookDenials(4, CONFIG, { fetchImpl: invalidHookFetch.fetchImpl });
    assert.equal(invalidHooks.kind, "invalid-response");
    assert.equal(invalidHooks.code, "autodev_control_api_invalid_hook_denials_response");
    assert.match(invalidHooks.message, /v2 hook-denials contract/u);
    assert.doesNotMatch(invalidHooks.message, /v1/u);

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
        commandLeaseRoots: [{ rootIndex: 1, status: "absent", active: 0, unresolved: 0, notLaunched: 0, settled: 0 }],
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
    const started = Promise.withResolvers<void>();
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        upstreamSignal = request.signal;
        started.resolve();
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

test("GitHub reads and mutations use their generated Incur operations", async () => {
    const workflows = {
        schema: "autodev-control-github-v2",
        source: ".github/workflows",
        readOnly: false,
        capabilities: {
            workflowEnablement: { supported: true, available: true, reason: null },
            managedJobEnablement: { supported: true, available: true, reason: null },
            dispatch: false,
            cancel: false,
            rerun: false,
            scheduleMutation: false,
            definitionEdits: false
        },
        catalogStatus: "valid",
        totalWorkflows: 1,
        workflows: [
            {
                id: "_scheduler.yml",
                name: "scheduler",
                path: ".github/workflows/_scheduler.yml",
                events: ["schedule"],
                schedules: ["*/15 * * * *"]
            }
        ],
        runtimeFactsAvailable: false,
        runtimeStatus: "unavailable",
        runtimeMessage: null,
        repository: null,
        stats: null,
        recentRuns: null,
        scheduling: {
            status: "valid",
            source: ".github/workflows/weights.json",
            revision: "a".repeat(64),
            message: null,
            sharedScheduler: null,
            agents: [],
            repositories: [],
            managedJobs: []
        }
    };

    const readFetch = stubbedFetch(incurSuccess(workflows));
    const read = await fetchGithubWorkflows(CONFIG, { fetchImpl: readFetch.fetchImpl });
    assert.equal(read.kind, "ok");
    const readRequest = readFetch.requests[0]!.request;
    assert.equal(new URL(readRequest.url).pathname, "/control/operations/get-github-workflows");
    assert.equal(readRequest.method, "GET");
    assert.equal(readRequest.cache, "no-store");

    const workflowEnablement = {
        schema: "autodev-control-github-workflow-enablement-v1",
        repository: "SimulatorLife/AutoDev",
        workflowId: "_scheduler.yml",
        actionsWorkflowId: 101,
        enabled: false,
        previousState: "active",
        observedState: "disabled_manually",
        confirmed: true,
        actor: "autodev-local"
    };
    const workflowFetch = stubbedFetch(incurSuccess(workflowEnablement));
    const updatedWorkflow = await patchGithubWorkflowEnablement("_scheduler.yml", { enabled: false, expectedState: "active" }, CONFIG, {
        fetchImpl: workflowFetch.fetchImpl
    });
    assert.equal(updatedWorkflow.kind, "ok");
    const workflowRequest = workflowFetch.requests[0]!.request;
    assert.equal(new URL(workflowRequest.url).pathname, "/control/operations/update-github-workflow-enablement");
    assert.equal(workflowRequest.method, "PATCH");
    assert.deepEqual(await workflowRequest.clone().json(), {
        workflowId: "_scheduler.yml",
        enabled: false,
        expectedState: "active"
    });

    const managedJob = {
        schema: "autodev-control-github-managed-job-patch-v1",
        jobId: "scheduler:plan-and-dispatch",
        workflowId: "_scheduler.yml",
        enabled: false,
        previous: true,
        revision: "b".repeat(64),
        observedEnabled: false,
        confirmed: true,
        policyScope: "local_checkout",
        remoteApplied: false,
        actor: "autodev-local"
    };
    const jobFetch = stubbedFetch(incurSuccess(managedJob));
    const updatedJob = await patchGithubManagedJobEnablement(
        "scheduler:plan-and-dispatch",
        { enabled: false, expectedRevision: "a".repeat(64) },
        CONFIG,
        { fetchImpl: jobFetch.fetchImpl }
    );
    assert.equal(updatedJob.kind, "ok");
    const jobRequest = jobFetch.requests[0]!.request;
    assert.equal(new URL(jobRequest.url).pathname, "/control/operations/update-github-managed-job-enablement");
    assert.equal(jobRequest.method, "PATCH");
    assert.deepEqual(await jobRequest.clone().json(), {
        jobId: "scheduler:plan-and-dispatch",
        enabled: false,
        expectedRevision: "a".repeat(64)
    });

    const failedWorkflowFetch = stubbedFetch(
        { ok: false, error: { code: "autodev_control_github_state_conflict", message: "The workflow changed." } },
        409
    );
    const conflict = await patchGithubWorkflowEnablement("_scheduler.yml", { enabled: false, expectedState: "active" }, CONFIG, {
        fetchImpl: failedWorkflowFetch.fetchImpl,
        maxRetries: 3
    });
    assert.equal(conflict.kind, "http-error");
    assert.equal(failedWorkflowFetch.requests.length, 1, "a GitHub mutation is never retried");

    for (const request of [readRequest, workflowRequest, jobRequest]) {
        assert.equal(request.headers.get("authorization"), `Bearer ${CONFIG.serviceToken}`);
        assert.equal(request.headers.get("x-autodev-actor"), "autodev-local");
        assert.equal(request.headers.get("accept"), "application/json");
        assert.equal(request.cache, "no-store");
    }
});
