import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
    CONTROL_API_WORKSPACES_SCHEMA_ID,
    type ControlApiMcpRuntimeEvidence,
    type ControlApiMcpRuntimeResponse,
    type RecoveryDiagnosticsReportContract
} from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { McpsView } from "../src/features/mcps/McpsView.ts";
import { RecoveryBlockersPanel } from "../src/features/mcps/RecoveryBlockersPanel.ts";
import {
    McpCommandSchedulerEvidence,
    McpNativeTaskEvidence,
    McpObservedTools,
    McpPendingActivity,
    McpPendingCalls,
    McpServerNativeTaskActivity,
    McpServerNativeTasks
} from "../src/features/mcps/runtime-evidence.ts";
import { fetchMcpRuntime, fetchRecoveryDiagnostics } from "../src/lib/server/control-api.ts";

/**
The MCP runtime observation, exactly as the Runtime publishes it.

The Runtime does not observe the MCP client's own initialization, so it
publishes `null` for the two attempt counts rather than a zero: a zero
would claim the server was never brought up, which is a claim about a read
that never happens. The shared contract says so, and this fixture is typed
by that contract so the two cannot drift apart again.

They had drifted. The Console's reader required a number for both fields,
so it rejected the Runtime's own payload, which failed the whole response,
and every MCP server on the page read "Unknown" while the Runtime held
an observation of six of them.
*/
const incurSuccessResponse = (data: unknown): Response => Response.json({ ok: true, data });

const RUNTIME_PUBLISHED: ControlApiMcpRuntimeResponse = {
    schema: "autodev-control-mcp-runtime-v4",
    source: "runtime.telemetry",
    publishedAt: null,
    inFlight: null,
    nativeTasks: null,
    nativeTaskScopes: null,
    observedServers: 1,
    health: { ready: 0, error: 0, stale: 1, configured: 0, observed: 0 },
    servers: [
        {
            name: "lsp",
            health: "stale",
            lastSeenAt: "2026-11-03T19:02:21.397Z",
            lastStatus: "configured",
            initAttempts: null,
            toolDiscoveryAttempts: null,
            failures: 0,
            toolCalls: 0,
            averageDurationMs: 0,
            roles: [
                {
                    role: "orchestrator",
                    health: "stale",
                    lastSeenAt: "2026-11-03T19:02:21.397Z",
                    lastStatus: "configured"
                }
            ],
            tools: []
        }
    ]
};

const NO_NATIVE_TASKS = {
    working: 0,
    input_required: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    terminal_unknown: 0,
    uncertainBackends: 0
};

const NO_NATIVE_TASK_SCOPES = {
    scopes: [],
    overflowTasks: 0
};

function visibleText(markup: string): string {
    return markup.replaceAll(/<[^>]*>/gu, "").replaceAll(/\s+/gu, " ");
}

test("MCP observed tool names link to their server-qualified detail pages", () => {
    const evidence: ControlApiMcpRuntimeEvidence = {
        health: "observed",
        lastSeenAt: null,
        lastStatus: "ready",
        initAttempts: null,
        toolDiscoveryAttempts: null,
        failures: 0,
        toolCalls: 2,
        averageDurationMs: 3,
        roles: [],
        tools: [{ name: "read_file", count: 2, errors: 0 }]
    };
    const html = renderToStaticMarkup(React.createElement(McpObservedTools, { evidence, server: "filesystem server" }));

    assert.ok(html.includes('href="/tools/mcp__filesystem%20server__read_file"'));
});

test("the Console reads the MCP runtime observation the Runtime actually publishes", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const result = await fetchMcpRuntime(config, {
        fetchImpl: async () => incurSuccessResponse(RUNTIME_PUBLISHED)
    });
    assert.equal(result.kind, "ok", "the Runtime's own payload must be readable, or every MCP server reads 'Unknown'");
});

test("a workspace the gateway recorded by its physical ID is shown by name", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const known = `project-${"a".repeat(64)}`;
    const unknown = `project-${"b".repeat(64)}`;
    const scope = { server: "commands", tool: "test", role: "validator", sessionId: null, count: 1 };
    const runtime = {
        ...RUNTIME_PUBLISHED,
        publishedAt: "2026-11-28T12:00:00.000Z",
        inFlight: { scopes: [{ ...scope, workspace: known }], overflowCalls: 0 },
        nativeTasks: { ...NO_NATIVE_TASKS, completed: 3 },
        nativeTaskScopes: {
            scopes: [known, unknown, "owner/other"].map((workspace) => ({ ...scope, workspace, status: "completed" })),
            overflowTasks: 0
        }
    };
    const workspaces = {
        schema: CONTROL_API_WORKSPACES_SCHEMA_ID,
        source: "workspaces",
        readOnly: false,
        catalogStatus: "valid",
        revision: null,
        totalWorkspaces: 0,
        workspaces: [],
        reconciliation: {
            status: {
                convergence: "not-observed",
                desiredGeneration: null,
                observedGeneration: null,
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: "Not read."
            },
            history: []
        },
        observedProjectCatalog: {
            readOnly: true,
            status: "available",
            projects: [{ projectId: known, configuredWorkspaceIds: [], repositoryIds: ["owner/repository"], checkouts: [] }]
        }
    };
    const read = async (catalog: () => Response) => {
        const result = await fetchMcpRuntime(config, {
            fetchImpl: async (request) => (new Request(request).url.includes("list-workspace-catalog") ? catalog() : incurSuccessResponse(runtime))
        });
        assert.ok(result.kind === "ok", JSON.stringify(result));
        return {
            pending: result.data.inFlight?.scopes.map(({ workspace }) => workspace),
            tasks: result.data.nativeTaskScopes?.scopes.map(({ workspace }) => workspace)
        };
    };
    assert.deepEqual(await read(() => incurSuccessResponse(workspaces)), {
        pending: ["owner/repository"],
        tasks: ["owner/repository", "Unknown workspace", "owner/other"]
    });
    // Without the catalog the observation still stands, and no raw ID is shown.
    assert.deepEqual(await read(() => new Response("{}", { status: 400 })), {
        pending: ["Unknown workspace"],
        tasks: ["Unknown workspace", "Unknown workspace", "owner/other"]
    });
});

test("the Console still refuses an MCP runtime observation it cannot read", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const serve = (body: unknown) => ({
        fetchImpl: async () => incurSuccessResponse(body)
    });
    const server = RUNTIME_PUBLISHED.servers[0]!;
    for (const broken of [
        { ...RUNTIME_PUBLISHED, schema: "autodev-control-mcp-runtime-v0" },
        { ...RUNTIME_PUBLISHED, schema: "autodev-control-mcp-runtime-v1" },
        { ...RUNTIME_PUBLISHED, schema: "autodev-control-mcp-runtime-v2" },
        { ...RUNTIME_PUBLISHED, schema: "autodev-control-mcp-runtime-v3" },
        { ...RUNTIME_PUBLISHED, nativeTasks: undefined },
        { ...RUNTIME_PUBLISHED, nativeTaskScopes: undefined },
        {
            ...RUNTIME_PUBLISHED,
            nativeTasks: NO_NATIVE_TASKS,
            nativeTaskScopes: NO_NATIVE_TASK_SCOPES
        },
        {
            ...RUNTIME_PUBLISHED,
            publishedAt: "2026-11-28T12:00:00.000Z",
            nativeTasks: NO_NATIVE_TASKS,
            nativeTaskScopes: null
        },
        {
            ...RUNTIME_PUBLISHED,
            publishedAt: "2026-11-28T12:00:00.000Z",
            nativeTasks: null,
            nativeTaskScopes: NO_NATIVE_TASK_SCOPES
        },
        {
            ...RUNTIME_PUBLISHED,
            publishedAt: "2026-11-28T12:00:00.000Z",
            nativeTasks: { ...NO_NATIVE_TASKS, working: 1 },
            nativeTaskScopes: NO_NATIVE_TASK_SCOPES
        },
        {
            ...RUNTIME_PUBLISHED,
            publishedAt: "2026-11-28T12:00:00.000Z",
            nativeTasks: { ...NO_NATIVE_TASKS, uncertainBackends: -1 },
            nativeTaskScopes: NO_NATIVE_TASK_SCOPES
        },
        {
            ...RUNTIME_PUBLISHED,
            publishedAt: "2026-11-28T12:00:00.000Z",
            nativeTasks: { ...NO_NATIVE_TASKS, working: 1.5 },
            nativeTaskScopes: NO_NATIVE_TASK_SCOPES
        },
        {
            ...RUNTIME_PUBLISHED,
            publishedAt: "2026-11-28T12:00:00.000Z",
            nativeTasks: { ...NO_NATIVE_TASKS, taskId: "private-handle" },
            nativeTaskScopes: NO_NATIVE_TASK_SCOPES
        },
        {
            ...RUNTIME_PUBLISHED,
            publishedAt: "2026-11-28T12:00:00.000Z",
            nativeTasks: { ...NO_NATIVE_TASKS, working: 1 },
            nativeTaskScopes: {
                scopes: [
                    {
                        server: "lsp",
                        tool: "hover",
                        role: "explorer",
                        workspace: null,
                        sessionId: null,
                        status: "working",
                        count: 1,
                        taskId: "private-handle"
                    }
                ],
                overflowTasks: 0
            }
        },
        { ...RUNTIME_PUBLISHED, inFlight: undefined },
        { ...RUNTIME_PUBLISHED, publishedAt: undefined },
        { ...RUNTIME_PUBLISHED, publishedAt: "invalid" },
        { ...RUNTIME_PUBLISHED, inFlight: { scopes: [], overflowCalls: 0 } },
        { ...RUNTIME_PUBLISHED, inFlight: { scopes: [], overflowCalls: -1 } },
        {
            ...RUNTIME_PUBLISHED,
            inFlight: { scopes: [{ server: "lsp", count: 1 }], overflowCalls: 0 }
        },
        { ...RUNTIME_PUBLISHED, observedServers: "1" },
        {
            ...RUNTIME_PUBLISHED,
            health: { ...RUNTIME_PUBLISHED.health, ready: "1" }
        },
        { ...RUNTIME_PUBLISHED, servers: {} },
        // A verdict outside the Runtime's vocabulary is not a readiness claim, so
        // it must not be rendered as one.
        { ...RUNTIME_PUBLISHED, servers: [{ ...server, health: "healthy" }] },
        { ...RUNTIME_PUBLISHED, servers: [{ ...server, lastSeenAt: 17 }] },
        { ...RUNTIME_PUBLISHED, servers: [{ ...server, toolCalls: "4" }] },
        // A count is a number or the Runtime's own "not observed"; a string is
        // neither.
        { ...RUNTIME_PUBLISHED, servers: [{ ...server, initAttempts: "1" }] },
        {
            ...RUNTIME_PUBLISHED,
            servers: [{ ...server, toolDiscoveryAttempts: "1" }]
        },
        { ...RUNTIME_PUBLISHED, servers: [{ ...server, tools: [{ name: "x" }] }] },
        { ...RUNTIME_PUBLISHED, servers: [{ ...server, roles: [{ role: "x" }] }] }
    ]) {
        assert.equal((await fetchMcpRuntime(config, serve(broken))).kind, "invalid-response", JSON.stringify(broken));
    }
});

test("pending RPC display distinguishes first activity, zero, partial and unavailable", async () => {
    const publishedAt = "2026-11-28T12:00:00.000Z";
    const runtime: ControlApiMcpRuntimeResponse = {
        ...RUNTIME_PUBLISHED,
        publishedAt,
        observedServers: 0,
        servers: [],
        inFlight: {
            scopes: [
                {
                    server: "lsp",
                    tool: "lsp_hover",
                    role: "explorer",
                    workspace: "owner/repository",
                    sessionId: null,
                    count: 2
                }
            ],
            overflowCalls: 0
        }
    };
    const result = await fetchMcpRuntime(
        { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" },
        { fetchImpl: async () => incurSuccessResponse(runtime) }
    );
    assert.equal(result.kind, "ok");
    const pendingCalls = (value: ControlApiMcpRuntimeResponse | null, server: string) =>
        renderToStaticMarkup(React.createElement(McpPendingCalls, { runtime: value, server }));
    assert.match(pendingCalls(runtime, "lsp"), /Pending RPCs: 2/u);
    assert.match(pendingCalls(runtime, "filesystem"), /Pending RPCs: 0/u);
    assert.match(pendingCalls(null, "lsp"), /Pending RPCs: Unknown/u);
    assert.match(pendingCalls(RUNTIME_PUBLISHED, "lsp"), /Pending RPCs: Unknown/u);
    const partial: ControlApiMcpRuntimeResponse = {
        ...runtime,
        inFlight: { scopes: runtime.inFlight!.scopes, overflowCalls: 3 }
    };
    assert.match(pendingCalls(partial, "lsp"), /Pending RPCs: At least 2/u);
    assert.match(pendingCalls(partial, "filesystem"), /Pending RPCs: Partial: unknown/u);
    const html = renderToStaticMarkup(React.createElement(McpPendingActivity, { runtime: partial, server: "lsp" }));
    assert.match(html, /Pending RPCs: At least 2/u);
    assert.match(html, /Partial coverage: 3 gateway calls/u);
    assert.match(html, /lsp_hover/u);
    assert.match(visibleText(html), /role: explorer; workspace: owner\/repository; session: Unknown/u);
    assert.ok(html.includes('href="/agents/explorer"'));
    assert.ok(!html.includes('href="/workspaces/owner/repository"'));
    assert.match(html, /datetime="2026-11-28T12:00:00.000Z"/iu);
});

test("native Task evidence distinguishes unavailable, observed zero, scoped attribution, overflow and uncertain creation", async () => {
    const runtime: ControlApiMcpRuntimeResponse = {
        ...RUNTIME_PUBLISHED,
        publishedAt: "2026-11-28T12:00:00.000Z",
        nativeTasks: {
            ...NO_NATIVE_TASKS,
            working: 2,
            completed: 3,
            terminal_unknown: 1,
            uncertainBackends: 1
        },
        nativeTaskScopes: {
            scopes: [
                {
                    server: "commands",
                    tool: "test",
                    role: "validator",
                    workspace: "owner/repository",
                    sessionId: "session-1",
                    status: "working",
                    count: 2
                },
                {
                    server: "commands",
                    tool: "lint",
                    role: null,
                    workspace: null,
                    sessionId: null,
                    status: "completed",
                    count: 2
                },
                {
                    server: "lsp",
                    tool: "hover",
                    role: "explorer",
                    workspace: "AutoDev",
                    sessionId: null,
                    status: "terminal_unknown",
                    count: 1
                }
            ],
            overflowTasks: 1
        }
    };
    const result = await fetchMcpRuntime(
        { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" },
        { fetchImpl: async () => incurSuccessResponse(runtime) }
    );
    assert.equal(result.kind, "ok");
    const render = (value: ControlApiMcpRuntimeResponse | null) =>
        renderToStaticMarkup(React.createElement(McpNativeTaskEvidence, { runtime: value }));
    const partial = render(runtime);
    assert.match(partial, /Gateway-wide retained Task status, not confirmed execution/u);
    assert.match(partial, /Working \(last reported\)<\/dt><dd[^>]*>2<\/dd>/u);
    assert.match(partial, /Completed \(retained\)<\/dt><dd[^>]*>3<\/dd>/u);
    assert.match(partial, /Terminal, outcome unknown \(retained\)<\/dt><dd[^>]*>1<\/dd>/u);
    assert.match(partial, /Backends with uncertain creation<\/dt><dd[^>]*>1<\/dd>/u);
    assert.match(partial, /Partial coverage: uncertain creation/u);
    assert.match(partial, /Partial scope coverage: 1 retained Task lacked a retained scope/u);
    const partialText = visibleText(partial);
    assert.match(partialText, /commands \/ test — 2 working \(last reported\); role: validator; workspace: owner\/repository; session: session-1/u);
    assert.match(partialText, /commands \/ lint — 2 completed \(retained\); role: Unknown; workspace: Unknown; session: Unknown/u);
    assert.match(partialText, /lsp \/ hover — 1 terminal, outcome unknown \(retained\); role: explorer; workspace: AutoDev; session: Unknown/u);
    assert.equal(partial.includes('href="/workspaces/AutoDev"'), false);
    assert.ok(partial.includes('href="/mcps/commands"'));
    assert.ok(partial.includes('href="/tools/mcp__commands__test"'));
    assert.ok(partial.includes('href="/agents/validator"'));
    assert.ok(!partial.includes('href="/workspaces/owner/repository"'));
    assert.ok(partial.includes('href="/usage?sessionId=session-1"'));

    // Per-server labels stay lower bounds under overflow/uncertainty and never claim 0.
    const nativeTasks = (value: ControlApiMcpRuntimeResponse | null, server: string) =>
        renderToStaticMarkup(React.createElement(McpServerNativeTasks, { runtime: value, server }));
    assert.match(nativeTasks(runtime, "commands"), /Native Tasks: At least 2 active, 2 retained/u);
    assert.match(nativeTasks(runtime, "lsp"), /Native Tasks: At least 1 retained/u);
    assert.match(nativeTasks(runtime, "filesystem"), /Native Tasks: Partial: unknown/u);
    assert.match(nativeTasks(null, "commands"), /Native Tasks: Unknown/u);
    assert.match(nativeTasks(RUNTIME_PUBLISHED, "commands"), /Native Tasks: Unknown/u);

    const completeRuntime: ControlApiMcpRuntimeResponse = {
        ...runtime,
        nativeTasks: {
            ...NO_NATIVE_TASKS,
            working: 2,
            completed: 2,
            terminal_unknown: 1,
            uncertainBackends: 0
        },
        nativeTaskScopes: {
            scopes: runtime.nativeTaskScopes!.scopes,
            overflowTasks: 0
        }
    };
    assert.match(nativeTasks(completeRuntime, "commands"), /Native Tasks: 2 active, 2 retained/u);
    assert.match(nativeTasks(completeRuntime, "lsp"), /Native Tasks: 1 retained/u);
    assert.match(nativeTasks(completeRuntime, "filesystem"), /Native Tasks: 0/u);

    const maskedSessionMarkup = renderToStaticMarkup(
        React.createElement(McpNativeTaskEvidence, {
            runtime: completeRuntime,
            formatSessionId: () => "redacted-session"
        })
    );
    assert.match(visibleText(maskedSessionMarkup), /session: redacted-session/u);
    assert.equal(maskedSessionMarkup.includes('href="/usage?sessionId=session-1"'), false);

    const detailHtml = renderToStaticMarkup(
        React.createElement(McpServerNativeTaskActivity, {
            runtime: completeRuntime,
            server: "commands"
        })
    );
    assert.match(detailHtml, /Native Tasks: 2 active, 2 retained/u);
    assert.match(visibleText(detailHtml), /test — 2 working \(last reported\); role: validator; workspace: owner\/repository; session: session-1/u);
    assert.ok(detailHtml.includes('href="/tools/mcp__commands__test"'));
    assert.ok(detailHtml.includes('href="/usage?sessionId=session-1"'));
    assert.doesNotMatch(detailHtml, /href="\/tools\/mcp__lsp__hover"/u);

    const otherServerDetail = renderToStaticMarkup(
        React.createElement(McpServerNativeTaskActivity, {
            runtime: completeRuntime,
            server: "filesystem"
        })
    );
    assert.match(otherServerDetail, /Native Tasks: 0/u);
    assert.match(otherServerDetail, /No background tasks recorded for this server/u);

    const empty = render({
        ...runtime,
        nativeTasks: NO_NATIVE_TASKS,
        nativeTaskScopes: NO_NATIVE_TASK_SCOPES
    });
    assert.match(empty, /Working \(last reported\)<\/dt><dd[^>]*>0<\/dd>/u);
    assert.doesNotMatch(empty, /Partial coverage|Partial scope coverage|Unknown/u);
    for (const unavailable of [null, RUNTIME_PUBLISHED]) {
        const html = render(unavailable);
        assert.match(html, /Unknown/u);
        assert.doesNotMatch(html, /Working \(last reported\)<\/dt>/u);
    }
    const view = readFileSync(new URL("../src/features/mcps/McpsView.ts", import.meta.url), "utf8");
    assert.match(view, /React\.createElement\(McpLiveNativeTaskEvidence, \{ runtime \}\)/u);
    const detailView = readFileSync(new URL("../src/features/mcps/McpDetailView.ts", import.meta.url), "utf8");
    assert.match(detailView, /React\.createElement\(McpLiveServerNativeTasks,/u);
    assert.match(detailView, /React\.createElement\(McpLiveServerNativeTaskActivity,/u);
});

test("command scheduler evidence keeps execution and subscriber counts distinct", async () => {
    const runtime: ControlApiMcpRuntimeResponse = {
        ...RUNTIME_PUBLISHED,
        publishedAt: "2026-11-28T12:00:00.000Z",
        commandScheduler: {
            activeExecutions: 1,
            activeSubscribers: 3,
            queuedRequests: 2,
            quarantinedWorkspaces: 0,
            executionStarts: 4,
            joinedRequests: 5
        }
    };
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    assert.equal(
        (
            await fetchMcpRuntime(config, {
                fetchImpl: async () => incurSuccessResponse(runtime)
            })
        ).kind,
        "ok"
    );
    const render = (value: ControlApiMcpRuntimeResponse | null) =>
        renderToStaticMarkup(React.createElement(McpCommandSchedulerEvidence, { runtime: value }));
    const html = render(runtime);
    assert.match(html, /Active executions<\/dt><dd[^>]*>1<\/dd>/u);
    assert.match(html, /Active subscribers<\/dt><dd[^>]*>3<\/dd>/u);
    assert.match(html, /Queued requests<\/dt><dd[^>]*>2<\/dd>/u);
    assert.match(html, /Joined requests<\/dt><dd[^>]*>5<\/dd>/u);
    assert.match(render(RUNTIME_PUBLISHED), /Unknown/u);
    const view = readFileSync(new URL("../src/features/mcps/McpsView.ts", import.meta.url), "utf8");
    assert.match(view, /React\.createElement\(McpLiveCommandSchedulerEvidence, \{ runtime \}\)/u);
});

test("an invalid MCP source has one reason and a concise empty state", () => {
    const html = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [],
            runtime: null,
            sourceValidity: false,
            validationIssues: []
        })
    );

    assert.match(html, /no MCP configuration was projected/u);
    assert.match(html, /No servers to show\./u);
});

test("MCP list and detail pages mount the shared gateway live-poll provider", () => {
    for (const relativePath of ["../app/mcps/page.tsx", "../app/mcps/[name]/page.tsx"]) {
        const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
        assert.match(source, /React\.createElement\(\s*McpLiveProjectionProvider/u);
    }
});

test("command scheduler evidence renders activeCommands phase and stall indicator", () => {
    const runtime: ControlApiMcpRuntimeResponse = {
        ...RUNTIME_PUBLISHED,
        publishedAt: "2026-12-05T22:00:00.000Z",
        commandScheduler: {
            activeExecutions: 1,
            activeSubscribers: 2,
            queuedRequests: 0,
            quarantinedWorkspaces: 0,
            executionStarts: 1,
            joinedRequests: 1,
            activeCommands: [
                {
                    commandId: "test",
                    phase: "executing",
                    elapsedMs: 75_000,
                    subscribers: 2,
                    possiblyStalled: true
                }
            ]
        }
    };
    const html = renderToStaticMarkup(React.createElement(McpCommandSchedulerEvidence, { runtime }));
    assert.match(html, /test — executing; elapsed: 75s; subscribers: 2 \(possibly stalled\)/u);
});

test("fetchRecoveryDiagnostics validates contract and RecoveryBlockersPanel renders unavailable, clean, and blocked states", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const cleanReport: RecoveryDiagnosticsReportContract = {
        summary: {
            totalCoordinators: 2,
            blockedCoordinators: 0,
            totalCommandLeases: 1,
            blockedCommandLeases: 0
        },
        xacpxCoordinators: [],
        commandLeaseRoots: [{ rootIndex: 1, status: "observed", active: 1, unresolved: 0, notLaunched: 0, settled: 0 }],
        commandLeases: [],
        specializedTurns: { status: "observed", reservations: [] }
    };
    const blockedReport: RecoveryDiagnosticsReportContract = {
        summary: {
            totalCoordinators: 2,
            blockedCoordinators: 1,
            totalCommandLeases: 1,
            blockedCommandLeases: 1
        },
        xacpxCoordinators: [
            {
                directoryHash: "abc123",
                coordinatorSession: "chatgpt-conv-1",
                workspace: "/workspace/autodev",
                liveOwner: false,
                mayHaveExecuted: true,
                terminal: false,
                legacyDirty: false,
                recoveryState: "failed_process_observation",
                blockingScopes: [],
                recommendedAction: "Inspect coordinator checkpoint and reconcile.",
                recoveryTickets: 1,
                settledTickets: 0,
                checkpointDigest: "deadbeef"
            }
        ],
        commandLeaseRoots: [{ rootIndex: 1, status: "observed", active: 0, unresolved: 1, notLaunched: 0, settled: 0 }],
        commandLeases: [
            {
                rootIndex: 1,
                processEvidence: "unresolved",
                launchProvenNotStarted: false,
                workspaceKey: "ws-key-1",
                recoveryGuardPresent: true,
                state: "unverifiable",
                supervised: true,
                holder: 1234,
                command: 5678,
                isHolderAlive: false,
                isCommandAlive: false,
                settlement: "uncertain"
            }
        ],
        specializedTurns: {
            status: "observed",
            reservations: [
                {
                    id: "f705ad25-3a1c-4cde-99be-4ee415d217ad",
                    provider: "codex",
                    model: "gpt-6-luna",
                    supervisorPid: 123,
                    state: "unverified",
                    recommendedAction: "Inspect supervisor settlement evidence."
                }
            ]
        }
    };

    const ok = await fetchRecoveryDiagnostics(config, {
        fetchImpl: async () => incurSuccessResponse(blockedReport)
    });
    assert.equal(ok.kind, "ok");
    const bad = await fetchRecoveryDiagnostics(config, {
        fetchImpl: async () => incurSuccessResponse({ invalid: true })
    });
    assert.equal(bad.kind, "invalid-response");

    const unavailableHtml = renderToStaticMarkup(React.createElement(RecoveryBlockersPanel, { report: null }));
    assert.match(unavailableHtml, /Unknown/u);
    assert.match(unavailableHtml, /could not be read/u);

    const cleanHtml = renderToStaticMarkup(React.createElement(RecoveryBlockersPanel, { report: cleanReport }));
    assert.match(cleanHtml, /No recovery blockers/u);

    const blockedHtml = renderToStaticMarkup(React.createElement(RecoveryBlockersPanel, { report: blockedReport }));
    assert.match(blockedHtml, /3 recovery blockers/u);
    assert.match(blockedHtml, /Inspect supervisor settlement evidence/u);
    assert.match(blockedHtml, /f705ad25-3a1c-4cde-99be-4ee415d217ad/u);
    for (const commandLeaseRoots of [
        null,
        [{ rootIndex: 1, status: "absent", active: 0, unresolved: 0, notLaunched: 0, settled: 0 }] as const,
        [...cleanReport.commandLeaseRoots!, { rootIndex: 2, status: "unreadable", active: 0, unresolved: 0, notLaunched: 0, settled: 0 }] as const
    ]) {
        const incompleteHtml = renderToStaticMarkup(React.createElement(RecoveryBlockersPanel, { report: { ...cleanReport, commandLeaseRoots } }));
        assert.match(incompleteHtml, /Command lease recovery only partly known/u);
        assert.doesNotMatch(incompleteHtml, /No recovery blockers/u);
        assert.match(incompleteHtml, /not a terminal MCP command-task receipt/u);
    }
    const unreadableHtml = renderToStaticMarkup(
        React.createElement(RecoveryBlockersPanel, {
            report: { ...cleanReport, specializedTurns: { status: "unreadable", reservations: [] } }
        })
    );
    assert.match(unreadableHtml, /Turn recovery evidence could not be read/u);
    assert.doesNotMatch(unreadableHtml, /No recovery blockers/u);
    assert.match(blockedHtml, /chatgpt-conv-1/u);
    assert.match(blockedHtml, /failed_process_observation/u);
    assert.match(blockedHtml, /ws-key-1/u);
});

function recoveryReportWithRetainedCount(count: number): RecoveryDiagnosticsReportContract {
    return {
        summary: {
            totalCoordinators: count,
            blockedCoordinators: count,
            totalCommandLeases: count,
            blockedCommandLeases: count
        },
        xacpxCoordinators: Array.from({ length: count }, (_, index) => ({
            directoryHash: `directory-${index}`,
            coordinatorSession: `coordinator-${index + 1}`,
            workspace: `/workspace-${index}`,
            liveOwner: false,
            mayHaveExecuted: true,
            terminal: false,
            legacyDirty: false,
            recoveryState: "failed_process_observation",
            blockingScopes: [],
            recommendedAction: "Inspect coordinator checkpoint and reconcile.",
            recoveryTickets: 1,
            settledTickets: 0,
            checkpointDigest: `digest-${index}`
        })),
        commandLeaseRoots: [{ rootIndex: 1, status: "observed", active: 0, unresolved: count, notLaunched: 0, settled: 0 }],
        commandLeases: Array.from({ length: count }, (_, index) => ({
            rootIndex: 1,
            processEvidence: "unresolved",
            launchProvenNotStarted: false,
            workspaceKey: `workspace-${index + 1}`,
            recoveryGuardPresent: true,
            state: "unverifiable",
            supervised: false,
            holder: null,
            command: null,
            isHolderAlive: false,
            isCommandAlive: false,
            settlement: "uncertain"
        })),
        specializedTurns: {
            status: "observed",
            reservations: Array.from({ length: count }, (_, index) => ({
                id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
                provider: "codex",
                model: "gpt-6-luna",
                supervisorPid: null,
                state: "unverified",
                recommendedAction: "Inspect supervisor settlement evidence."
            }))
        }
    };
}

function retainedListItemCount(markup: string, name: string): number {
    const list = new RegExp(String.raw`<ul[^>]*data-retained-list="${name}"[^>]*>([\s\S]*?)<\/ul>`, "u").exec(markup)?.[1] ?? "";
    return Array.from(list.matchAll(/<li\b/gu)).length;
}

test("recovery detail previews expand retained records without changing aggregate counts", () => {
    for (const count of [0, 12, 13]) {
        const markup = renderToStaticMarkup(React.createElement(RecoveryBlockersPanel, { report: recoveryReportWithRetainedCount(count) }));

        assert.ok(markup.includes(`${count} / ${count}`));
        if (count === 0) {
            assert.match(markup, /No recovery blockers/u);
            assert.doesNotMatch(markup, /data-retained-expansion=/u);
            assert.equal(retainedListItemCount(markup, "coordinators-preview"), 0);
            assert.equal(retainedListItemCount(markup, "leases-preview"), 0);
            assert.equal(retainedListItemCount(markup, "turns-preview"), 0);
            continue;
        }

        assert.match(
            markup,
            new RegExp(
                String.raw`Showing ${Math.min(count, 12)} of ${count} retained blocked XACPX coordinator details; ${count} blocked coordinators reported\.`,
                "u"
            )
        );
        assert.match(
            markup,
            new RegExp(
                String.raw`Showing ${Math.min(count, 12)} of ${count} retained unresolved Command workspace lease details; ${count} blocked command leases reported\.`,
                "u"
            )
        );
        assert.equal(retainedListItemCount(markup, "coordinators-preview"), Math.min(count, 12));
        assert.equal(retainedListItemCount(markup, "leases-preview"), Math.min(count, 12));
        assert.equal(retainedListItemCount(markup, "turns-preview"), Math.min(count, 12));

        if (count > 12) {
            assert.match(markup, /Show 1 more retained blocked XACPX coordinator detail/u);
            assert.match(markup, /Show 1 more retained unresolved Command workspace lease detail/u);
            assert.match(markup, /Show 1 more retained execution turn reservation/u);
            assert.equal(retainedListItemCount(markup, "coordinators-additional"), 1);
            assert.equal(retainedListItemCount(markup, "leases-additional"), 1);
            assert.equal(retainedListItemCount(markup, "turns-additional"), 1);
            assert.ok(markup.includes("coordinator-13"));
        } else {
            assert.doesNotMatch(markup, /data-retained-expansion=/u);
            assert.match(markup, /Showing 12 of 12 retained execution turn reservations/u);
        }
    }
});

test("recovery summaries expose reported blockers when no detail records were retained", () => {
    const report = recoveryReportWithRetainedCount(0);
    const partialReport: RecoveryDiagnosticsReportContract = {
        ...report,
        summary: {
            totalCoordinators: 4,
            blockedCoordinators: 2,
            totalCommandLeases: 3,
            blockedCommandLeases: 1
        }
    };
    const markup = renderToStaticMarkup(React.createElement(RecoveryBlockersPanel, { report: partialReport }));

    assert.match(markup, /3 recovery blockers/u);
    assert.match(markup, /Showing 0 of 0 retained blocked XACPX coordinator details; 2 blocked coordinators reported\./u);
    assert.match(markup, /Showing 0 of 0 retained unresolved Command workspace lease details; 1 blocked command leases reported\./u);
    assert.doesNotMatch(markup, /data-retained-list=/u);
    assert.doesNotMatch(markup, /coordinator-1|workspace-1/u);
});
