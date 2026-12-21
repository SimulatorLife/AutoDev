import assert from "node:assert/strict";
import test from "node:test";

import { CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID } from "@simulatorlife/autodev-core";

import {
    postWorkspacePlaytestingGrant,
    postWorkspacePlaytestingGrantRevocation,
    refreshProvider,
    resetProviderSettings,
    updateModelEnablement,
    updateProviderHost,
    updateProviderLimits,
    updateProviderRouting,
    type WorkspacePlaytestingGrantApproveSubmission,
    type WorkspacePlaytestingGrantRevokeSubmission
} from "../src/lib/server/control-api.ts";
import { PLAYTESTING_LIMITS } from "./support/workspace-playtesting-grant.ts";

const CONFIG = {
    baseUrl: "http://127.0.0.1:4101",
    serviceToken: "control-api-mutation-validation-test-token"
};

type CapturedRequest = {
    readonly request: Request;
};

/**
Order two request paths the way the default string order does, without relying
on the implicit string conversion of `Array#sort`.
*/
function compareRequestPaths(left: string, right: string): number {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}

function stubFetch(data: unknown): { readonly fetchImpl: typeof fetch; readonly requests: CapturedRequest[] } {
    const requests: CapturedRequest[] = [];
    return {
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            requests.push({ request });
            return Response.json({ ok: true, data, meta: { operation: "test" } });
        }) as typeof fetch,
        requests
    };
}

test("model enablement rejects a success payload that omits reconciliation", async () => {
    const api = stubFetch({
        schema: "autodev-control-model-v2",
        provider: "claude",
        model: "sonnet",
        enabled: false,
        previous: true,
        actor: "autodev-local"
    });

    const result = await updateModelEnablement({ provider: "codex", model: "gpt-6-luna", enabled: false }, CONFIG, {
        fetchImpl: api.fetchImpl
    });

    assert.equal(result.kind, "invalid-response");
    assert.equal(api.requests.length, 1);
    assert.equal(new URL(api.requests[0]!.request.url).pathname, "/control/operations/update-model-enablement");
    assert.deepEqual(await api.requests[0]!.request.clone().json(), {
        provider: "codex",
        model: "gpt-6-luna",
        enabled: false
    });
});

test("provider and workspace mutations reject responses outside their operation contracts", async () => {
    const api = stubFetch({
        schema: "autodev-control-provider-role-v3",
        provider: "codex",
        role: "orchestrator",
        priority: 1,
        model: "gpt-6",
        previous: null,
        actor: "autodev-local"
    });
    const workspaceApi = stubFetch({
        schema: CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID,
        workspaceId: "SimulatorLife/OtherRepo",
        workspaceEnabled: true,
        grant: null
    });
    const workspaceId = "SimulatorLife/AutoDev";
    const approval: WorkspacePlaytestingGrantApproveSubmission = {
        expectedRevision: null,
        limits: PLAYTESTING_LIMITS,
        inputKinds: ["keyboard"],
        allowRegistryInstall: false,
        allowRunningUrl: true,
        evidenceRetentionDays: 14,
        issueReporting: "off"
    };
    const revoke: WorkspacePlaytestingGrantRevokeSubmission = {
        expectedRevision: 1,
        grantId: "grant-stale",
        reason: "stale"
    };

    const results = await Promise.all([
        refreshProvider({ provider: "claude" }, CONFIG, { fetchImpl: api.fetchImpl }),
        updateProviderLimits({ provider: "codex", perSession: 2, acrossSessions: null }, CONFIG, { fetchImpl: api.fetchImpl }),
        updateProviderHost({ provider: "codex", host: null }, CONFIG, { fetchImpl: api.fetchImpl }),
        resetProviderSettings(CONFIG, { fetchImpl: api.fetchImpl }),
        updateProviderRouting({ provider: "codex", enabled: false }, CONFIG, { fetchImpl: api.fetchImpl }),
        postWorkspacePlaytestingGrant(workspaceId, approval, CONFIG, { fetchImpl: workspaceApi.fetchImpl }),
        postWorkspacePlaytestingGrantRevocation(workspaceId, revoke, CONFIG, { fetchImpl: workspaceApi.fetchImpl })
    ]);

    assert.deepEqual(
        results.map((result) => result.kind),
        ["invalid-response", "invalid-response", "invalid-response", "invalid-response", "invalid-response", "invalid-response", "invalid-response"]
    );
    assert.equal(api.requests.length, 5);
    assert.equal(workspaceApi.requests.length, 2);
    assert.deepEqual(
        api.requests.map(({ request }) => new URL(request.url).pathname).sort(compareRequestPaths),
        [
            "/control/operations/refresh-provider",
            "/control/operations/reset-provider-settings",
            "/control/operations/update-provider-host",
            "/control/operations/update-provider-limits",
            "/control/operations/update-provider-routing"
        ].sort(compareRequestPaths)
    );
    assert.deepEqual(
        workspaceApi.requests.map(({ request }) => new URL(request.url).pathname).sort(compareRequestPaths),
        ["/control/operations/approve-workspace-playtesting-grant", "/control/operations/revoke-workspace-playtesting-grant"].sort(
            compareRequestPaths
        )
    );
});

test("provider routing validates named agent-model mutations even when subagent scope is included", async () => {
    const api = stubFetch({
        schema: "autodev-control-provider-agent-model-v1",
        provider: "codex",
        role: "worker",
        model: "gpt-5.3-codex",
        previous: null,
        actor: "autodev-local",
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "worker=gpt-5.3-codex",
                observedGeneration: "worker=gpt-5.3-codex",
                lastApplyAt: "2026-10-16T12:00:00.000Z",
                lastObservationAt: "2026-10-16T12:00:00.000Z",
                lastError: null,
                explanation: "Converged."
            },
            history: []
        }
    });

    const result = await updateProviderRouting({ provider: "codex", scope: "subagent", agentRole: "worker", model: "gpt-5.3-codex" }, CONFIG, {
        fetchImpl: api.fetchImpl
    });

    assert.equal(result.kind, "ok");
    if (result.kind === "ok") {
        assert.equal(result.data.schema, "autodev-control-provider-agent-model-v1");
    }
    assert.equal(api.requests.length, 1);
});
