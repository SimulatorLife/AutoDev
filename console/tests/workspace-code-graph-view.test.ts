import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
    type ControlApiWorkspaceCodeGraphStatusResponse,
    type ControlApiWorkspaceRecord
} from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { WorkspaceCodeGraphLoading, WorkspaceCodeGraphSection } from "../src/features/workspaces/WorkspaceCodeGraphSection.ts";
import { WorkspaceDetailView } from "../src/features/workspaces/WorkspaceDetailView.ts";
import { fetchWorkspaceCodeGraphStatus } from "../src/lib/server/control-api.ts";

const WORKSPACE: ControlApiWorkspaceRecord = {
    id: "owner/repo",
    baseBranch: "main",
    enabled: true,
    agentRoles: null,
    configuration: { status: "configured" },
    runtime: { status: "not-observed" }
};

function renderWithGraph(options: {
    readonly codeGraphStatus?: ControlApiWorkspaceCodeGraphStatusResponse | null;
    readonly codeGraphUnavailable?: { readonly code: string; readonly message: string };
}): string {
    return renderToStaticMarkup(
        React.createElement(WorkspaceDetailView, {
            workspace: WORKSPACE,
            codeGraphSection: React.createElement(WorkspaceCodeGraphSection, {
                status: options.codeGraphStatus,
                unavailable: options.codeGraphUnavailable
            })
        })
    );
}

test("WorkspaceDetailView renders distinct code-graph states and fields without exposing a workspace root", () => {
    const readyMarkup = renderWithGraph({
        codeGraphStatus: {
            schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
            workspaceId: "owner/repo",
            state: "ready",
            files: 256,
            analysis: {
                mode: "semantic",
                backend: "native",
                parserDegradedFiles: 1,
                nativeFilesUsed: 253,
                nativeFilesFellBack: 2,
                label: "native semantic analysis"
            },
            builtAt: "2026-12-21T00:10:00.000Z",
            buildMs: 2400,
            pendingChangedFiles: 0
        }
    });
    assert.match(readyMarkup, /data-section="workspace-code-graph"/u);
    assert.match(readyMarkup, /<h2[^>]*>owner\/repo<\/h2>/u);
    assert.match(readyMarkup, /<h3[^>]*>Code graph<\/h3>/u);
    assert.doesNotMatch(readyMarkup, /<h2[^>]*>Code graph<\/h2>/u);
    assert.match(readyMarkup, /data-code-graph-state="ready"/u);
    assert.match(readyMarkup, />Ready</u);
    assert.match(readyMarkup, /256/u);
    assert.match(readyMarkup, /native semantic analysis \(native backend, 253 native, 2 fallback, 1 degraded\)/u);
    assert.match(readyMarkup, /2026-12-21T00:10:00\.000Z/u);
    assert.match(readyMarkup, /2\.4 s/u);

    const indexingMarkup = renderWithGraph({
        codeGraphStatus: {
            schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
            workspaceId: "owner/repo",
            state: "indexing",
            buildElapsedMs: 850,
            progress: { current: 15, total: 100, activity: "parsing" }
        }
    });
    assert.match(indexingMarkup, /data-code-graph-state="indexing"/u);
    assert.match(indexingMarkup, />Indexing</u);
    assert.match(indexingMarkup, /15 \/ 100 \(parsing\)/u);
    assert.match(indexingMarkup, /850 ms/u);

    const refreshingMarkup = renderWithGraph({
        codeGraphStatus: {
            schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
            workspaceId: "owner/repo",
            state: "refreshing",
            files: 256,
            pendingChangedFiles: 4
        }
    });
    assert.match(refreshingMarkup, /data-code-graph-state="refreshing"/u);
    assert.match(refreshingMarkup, />Refreshing</u);
    assert.match(refreshingMarkup, /Pending changed files/u);
    assert.match(refreshingMarkup, />4</u);

    const failedMarkup = renderWithGraph({
        codeGraphStatus: {
            schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
            workspaceId: "owner/repo",
            state: "failed",
            failure: { message: "Parser worker crashed", at: "2026-12-21T00:12:00.000Z" }
        }
    });
    assert.match(failedMarkup, /data-code-graph-state="failed"/u);
    assert.match(failedMarkup, />Failed</u);
    assert.match(failedMarkup, /Parser worker crashed \(2026-12-21T00:12:00\.000Z\)/u);

    const notBuiltMarkup = renderWithGraph({
        codeGraphStatus: {
            schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
            workspaceId: "owner/repo",
            state: "not_built"
        }
    });
    assert.match(notBuiltMarkup, /data-code-graph-state="not_built"/u);
    assert.match(notBuiltMarkup, />Not built</u);

    const noCheckoutMarkup = renderWithGraph({
        codeGraphStatus: {
            schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
            workspaceId: "owner/repo",
            state: "no_checkout",
            reason: "no_local_checkout",
            message: "This workspace has no configured local checkout path."
        }
    });
    assert.match(noCheckoutMarkup, /data-code-graph-state="no_checkout"/u);
    assert.match(noCheckoutMarkup, />No checkout</u);
    assert.match(noCheckoutMarkup, /no_local_checkout/u);

    const unavailableMarkup = renderWithGraph({
        codeGraphStatus: {
            schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
            workspaceId: "owner/repo",
            state: "unavailable",
            reason: "role_policy_denied",
            message: "No read-only role is permitted to query code-graph status for this workspace."
        }
    });
    assert.match(unavailableMarkup, /data-code-graph-state="unavailable"/u);
    assert.match(unavailableMarkup, />Unavailable</u);
    assert.match(unavailableMarkup, /role_policy_denied/u);

    const controlApiFailureMarkup = renderWithGraph({
        codeGraphStatus: null,
        codeGraphUnavailable: {
            code: "autodev_unreachable",
            message: "Control API is unreachable."
        }
    });
    assert.match(controlApiFailureMarkup, /data-code-graph-state="unavailable"/u);
    assert.match(controlApiFailureMarkup, /autodev_unreachable/u);
});

test("WorkspaceCodeGraphLoading gives the streamed status panel a clear pending state", () => {
    const markup = renderToStaticMarkup(React.createElement(WorkspaceCodeGraphLoading));
    assert.match(markup, /data-code-graph-state="loading"/u);
    assert.match(markup, /aria-busy="true"/u);
    assert.match(markup, /<h3[^>]*>Code graph<\/h3>/u);
    assert.doesNotMatch(markup, /<h2[^>]*>Code graph<\/h2>/u);
    assert.match(markup, /Loading code-graph status/u);
});

test("fetchWorkspaceCodeGraphStatus validates schema and refuses mismatched workspaceId", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "test-token" };
    const validPayload: ControlApiWorkspaceCodeGraphStatusResponse = {
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId: "owner/repo",
        state: "ready",
        files: 10
    };

    const okResult = await fetchWorkspaceCodeGraphStatus("owner/repo", config, {
        fetchImpl: () => Promise.resolve(Response.json({ ok: true, data: validPayload })),
        maxRetries: 0
    });
    assert.equal(okResult.kind, "ok");
    if (okResult.kind === "ok") assert.deepEqual(okResult.data, validPayload);

    const mismatchResult = await fetchWorkspaceCodeGraphStatus("owner/other", config, {
        fetchImpl: () => Promise.resolve(Response.json({ ok: true, data: validPayload })),
        maxRetries: 0
    });
    assert.equal(mismatchResult.kind, "invalid-response");

    const leakedRootResult = await fetchWorkspaceCodeGraphStatus("owner/repo", config, {
        fetchImpl: () => Promise.resolve(Response.json({ ok: true, data: { ...validPayload, root: "/Users/example/repo" } })),
        maxRetries: 0
    });
    assert.equal(leakedRootResult.kind, "invalid-response");
});
