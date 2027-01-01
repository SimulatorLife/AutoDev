import assert from "node:assert/strict";
import test from "node:test";

import {
    isSessionDiagnosticsReport,
    isSessionFleetScanResponse,
    isSessionHookDenialsResponse,
    type NativeInvocationEvidence,
    type NativeTranscriptEvidence,
    type NativeTurnBoundary,
    type NativeTurnOrigin,
    type NativeTurnSegment,
    renderSessionDiagnosticsReport,
    type SessionDiagnosticsReport,
    type UsageSessionEvidence
} from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { DIAGNOSTICS_SESSION_ID, fleetScanResponse, hookDenialsResponse, sessionDiagnosticsReport } from "../e2e/session-diagnostics-fixture.ts";
import { InlineDisplayToggle } from "../src/components/ui/InlineDisplayToggle.ts";
import { measureRepresentations } from "../src/components/ui/measure.ts";
import {
    SessionDiagnosticsView,
    type SessionDiagnosticsViewState,
    type SessionLinkedGoalMcpUsageEntry,
    type SessionLinkedGoalMcpUsageSummary
} from "../src/features/usage/SessionDiagnosticsView.ts";
import { UsageFleetDiagnosticsView } from "../src/features/usage/UsageFleetDiagnosticsView.ts";
import type { ObservedProjectCatalog } from "../src/lib/observed-project-context.ts";
import { agentDetailHref, mcpDetailHref, mcpToolPath, skillDetailHref, usageSessionHref } from "../src/lib/routes.ts";

function render(
    tab: string,
    threadId?: string,
    report = sessionDiagnosticsReport(),
    customRange?: SessionDiagnosticsViewState["customRange"],
    spans: UsageSessionEvidence | null = null,
    goalMcpUsage?: SessionLinkedGoalMcpUsageSummary | null,
    observedProjectCatalog?: ObservedProjectCatalog
): string {
    assert.ok(isSessionDiagnosticsReport(report));
    const state: SessionDiagnosticsViewState = {
        scope: { kind: "session", sessionId: DIAGNOSTICS_SESSION_ID },
        sessionId: DIAGNOSTICS_SESSION_ID,
        range: customRange ? "CUSTOM" : "24H",
        ...(customRange && { customRange }),
        tab,
        spanOffset: 0,
        spanLimit: 50,
        spanSort: "desc",
        eventsOffset: 0,
        eventsLimit: 50,
        itemsOffset: 0,
        itemsLimit: 50,
        threadId,
        failureCategory: undefined
    };
    return renderToStaticMarkup(
        SessionDiagnosticsView({
            state,
            report,
            diagnosticsFailure: null,
            spans,
            spansFailure: null,
            ...(goalMcpUsage !== undefined && { goalMcpUsage }),
            ...(observedProjectCatalog !== undefined && { observedProjectCatalog }),
            spanHrefFor: () => "/usage"
        })
    );
}

test("session details show exact observed project and checkout context", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const catalog: ObservedProjectCatalog = {
        readOnly: true,
        status: "available",
        projects: [
            {
                projectId: "project_session_context",
                configuredWorkspaceIds: [],
                repositoryIds: [],
                checkouts: [
                    {
                        checkoutId: "checkout_session_context",
                        checkoutRoot: "/repo/session-context",
                        branch: "feature/session-context",
                        identityKind: "git"
                    }
                ]
            }
        ]
    };
    const report = {
        ...base,
        threads: base.threads.map((thread) => (thread.parentId === null ? { ...thread, cwd: "/repo/session-context" } : thread))
    };
    const markup = render("overview", undefined, report, undefined, null, undefined, catalog);

    assert.match(markup, /data-observed-project-state="matched"/u);
    assert.match(markup, /project_session_context/u);
    assert.match(markup, /checkout_session_context/u);
    assert.match(markup, /feature\/session-context/u);

    const unknown = {
        ...report,
        clientSurface: "chatgpt" as const,
        nativeSession: {
            startedAt: null,
            lastObservedAt: "2026-12-27T12:00:00.000Z",
            endedAt: null,
            model: null,
            workspace: null,
            workspaceBindingObserved: true as const,
            workspaceHistory: ["project_session_context"]
        }
    };
    const unknownMarkup = render("overview", undefined, unknown, undefined, null, undefined, catalog);
    assert.match(unknownMarkup, /data-observed-project-state="unobserved"/u);
    assert.doesNotMatch(unknownMarkup, /data-observed-project="project_session_context"/u);
    assert.match(unknownMarkup, /The workspace is unknown/u);
});

test("session overview labels unavailable chart evidence separately from observed empty series", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));

    const unavailable = {
        ...base,
        found: false,
        rootSessionId: null,
        threads: [],
        router: [],
        acpPins: [],
        delegatedTasks: [],
        peerRequests: [],
        linkedGoals: [],
        nativeSession: undefined,
        aggregates: {
            ...base.aggregates,
            threadCount: 0,
            totalTokens: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            turnsTotal: 0,
            turnsByOutcome: {},
            toolCallsCoverage: "not_covered" as const,
            toolCallsTotal: null,
            toolCallsByName: {},
            toolFailuresTotal: 0,
            toolFailuresByCategory: {},
            routerRequests: 0,
            byProvider: {}
        }
    };
    const unavailableMarkup = render("overview", undefined, unavailable);
    assert.match(unavailableMarkup, /Router request evidence is unavailable for this session\./u);
    assert.match(unavailableMarkup, /Turn outcome evidence is unavailable because no transcript of this session was found\./u);
    assert.match(unavailableMarkup, /Tool call evidence is unavailable because no transcript of this session was found\./u);
    assert.match(unavailableMarkup, /Tool failure evidence is unavailable because no transcript of this session was found\./u);

    const lifecycleOnly: Record<string, unknown> = {
        ...unavailable,
        found: true,
        rootSessionId: base.rootSessionId,
        nativeSession: {
            startedAt: null,
            lastObservedAt: "2026-12-10T12:00:00.000Z",
            endedAt: null,
            model: null,
            workspace: null
        }
    };
    const lifecycleMarkup = render("overview", undefined, lifecycleOnly);
    for (const label of ["Requests by provider", "Turns by outcome", "Top tool calls", "Tool failures by category"]) {
        assert.doesNotMatch(lifecycleMarkup, new RegExp(label, "u"));
    }

    const thread = base.threads[0];
    const router = base.router[0];
    assert.ok(thread);
    assert.ok(router);
    const observedEmpty = {
        ...base,
        threads: [
            {
                ...thread,
                counts: { ...thread.counts, turns: 0 },
                turns: [],
                tools: {},
                toolFailures: [],
                investigation: { ...thread.investigation, toolCalls: 0 }
            }
        ],
        router: [{ ...router, requests: 0, providerSequence: [], modelSequence: [] }],
        aggregates: {
            ...base.aggregates,
            threadCount: 1,
            turnsTotal: 0,
            turnsByOutcome: {},
            toolCallsCoverage: "observed" as const,
            toolCallsTotal: 0,
            toolCallsByName: {},
            toolFailuresTotal: 0,
            toolFailuresByCategory: {},
            routerRequests: 0,
            byProvider: {}
        }
    };
    const emptyMarkup = render("overview", undefined, observedEmpty);
    assert.match(emptyMarkup, /No requests were recorded for this session\./u);
    assert.match(emptyMarkup, /No turn outcomes were recorded in this session\./u);
    assert.match(emptyMarkup, /No tool calls were recorded in this session\./u);
    assert.match(emptyMarkup, /No tool failures were recorded in this session\./u);

    const populatedMarkup = render("overview", undefined, base);
    for (const value of ["antigravity", "claude", "completed", "read_file", "spawn_agent", "pretooluse-hook"]) {
        assert.ok(populatedMarkup.includes(value), value);
    }
    assert.doesNotMatch(
        populatedMarkup,
        /Router request evidence is unavailable|Turn outcome evidence is unavailable|Tool call evidence is unavailable|Tool failure evidence is unavailable/u
    );
    assert.doesNotMatch(
        populatedMarkup,
        /No requests were recorded in recorded router evidence|No turn outcomes were recorded in this session|No tool calls were recorded in this session|No tool failures were recorded in this session/u
    );
});

test("session navigation keeps the exact custom historical date bounds", () => {
    const customRange = { startDate: "2026-09-03", endDate: "2026-09-08" };
    for (const tab of ["overview", "threads", "failures", "requests", "spans"]) {
        const markup = render(tab, undefined, sessionDiagnosticsReport(), customRange);
        const links = Array.from(markup.matchAll(/href="(\/usage\?[^"]+)"/gu), (match) => {
            const href = match[1];
            assert.ok(href);
            return new URL(href.replaceAll("&amp;", "&"), "https://console.invalid").searchParams;
        }).filter((parameters) => parameters.get("sessionId") === DIAGNOSTICS_SESSION_ID);
        assert.ok(links.length >= 5, tab);
        for (const parameters of links) {
            assert.equal(parameters.get("range"), "CUSTOM");
            assert.equal(parameters.get("startDate"), customRange.startDate);
            assert.equal(parameters.get("endDate"), customRange.endDate);
        }
    }
});

test("shared session URL builder preserves custom span paging and preset scope", () => {
    const scope = {
        sessionId: DIAGNOSTICS_SESSION_ID,
        range: "CUSTOM",
        customRange: { startDate: "2026-09-03", endDate: "2026-09-08" },
        tab: "spans"
    };
    const changes = { spanOffset: 200, spanLimit: 50, spanSort: "asc", spanId: "abc" };
    const parameters = new URL(usageSessionHref(scope, changes), "https://console.invalid").searchParams;
    assert.equal(parameters.get("sessionId"), DIAGNOSTICS_SESSION_ID);
    assert.equal(parameters.get("startDate"), scope.customRange.startDate);
    assert.equal(parameters.get("endDate"), scope.customRange.endDate);
    assert.equal(parameters.get("spanOffset"), "200");
    assert.equal(parameters.get("spanId"), "abc");
    const preset = new URL(usageSessionHref({ ...scope, range: "24H" }, changes), "https://console.invalid").searchParams;
    assert.equal(preset.get("range"), "24H");
    assert.equal(preset.has("startDate"), false);
    assert.equal(preset.has("endDate"), false);
});

test("resource detail URL builders encode names as route segments", () => {
    assert.equal(agentDetailHref("browser tester"), "/agents/browser%20tester");
    assert.equal(mcpDetailHref("filesystem server"), "/mcps/filesystem%20server");
    assert.equal(mcpToolPath("filesystem server", "read_file"), "/tools/mcp__filesystem%20server__read_file");
    assert.equal(skillDetailHref("code review"), "/skills/code%20review");
});

test("session activity links attributed MCP and skill names to their detail pages", () => {
    const evidence: UsageSessionEvidence = {
        total: 1,
        limit: 50,
        offset: 0,
        hasMore: false,
        partial: false,
        estimatedCostUsd: null,
        spans: [],
        toolCalls: {
            status: "observed",
            partial: false,
            rows: [
                {
                    server: "filesystem server",
                    tool: "read_file",
                    calls: 2,
                    errors: 0,
                    totalDurationMs: 3000,
                    slowestDurationMs: 2500,
                    firstCalledAt: "2026-12-03T12:00:30.000Z"
                },
                { server: null, tool: "unknown", calls: 1, errors: 0, totalDurationMs: null, slowestDurationMs: null, firstCalledAt: null }
            ]
        },
        providerToolActivity: {
            status: "reported",
            partial: true,
            reportingAttempts: 3,
            observedCalls: 8,
            completedCalls: 2,
            failedCalls: 2,
            cancelledCalls: 1,
            unknownOutcomes: 3,
            unmatchedCalls: 1,
            runningMs: null,
            waitingMs: null,
            attemptMs: 24_500
        },
        toolElapsedMs: 5900,
        skillReads: {
            status: "observed",
            partial: false,
            rows: [{ skill: "code review", reads: 1, errors: 0 }]
        }
    };
    const markup = render("overview", undefined, sessionDiagnosticsReport(), undefined, evidence);
    assert.match(markup, /<a\b[^>]*href="\/mcps\/filesystem%20server"[^>]*>filesystem server<\/a>/u);
    assert.match(markup, /<a\b[^>]*href="\/skills\/code%20review"[^>]*>code review<\/a>/u);
    assert.ok(markup.includes('href="/tools/mcp__filesystem%20server__read_file"'));
    assert.match(markup, /Unattributed server/u);
    // Two calls of 3 s together: their average and the slowest. An untimed call says so.
    for (const value of ["Average time", "Slowest", "1.5 s", "2.5 s", ">Unknown<"]) assert.ok(markup.includes(value), value);
    assert.match(markup, /Provider tool activity/u);
    assert.match(markup, /Partial lower bound across 3 reporting attempt/u);
    assert.match(markup, /≥8/u);
    assert.match(markup, /not added to the gateway MCP total/u);
    assert.doesNotMatch(markup, /<a\b[^>]*>Unattributed server<\/a>/u);
});

test("the threads table shows authoritative per-thread routed providers", () => {
    const report = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(report));
    const summary = report.router[0];
    assert.ok(summary);
    const markup = render("overview");
    for (const header of ["Role", "Routed provider(s)", "Model"]) {
        assert.ok(markup.includes(`>${header}<`));
    }
    assert.ok(markup.includes('href="/agents/orchestrator"'));
    // A thread the router saw shows the upstream models it was served by...
    assert.match(markup, />gemini → sonnet</);
    // ...and one it did not see falls back to the model Codex requested.
    assert.match(markup, />autodev\/orchestrator</);
    assert.ok(markup.includes('href="/providers/antigravity"'));
    assert.ok(markup.includes('href="/providers/claude"'));
    assert.doesNotMatch(markup, />local_model_router</);
    // A thread the router never saw went to its own provider directly: the
    // rollout names it, so the cell says so rather than "Unknown".
    assert.match(markup, />claude \(direct, not routed\)</);
    const unnamed = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(unnamed));
    const unrouted = unnamed.threads.find((thread) => unnamed.router.every((entry) => entry.thread !== thread.id));
    assert.ok(unrouted);
    const withoutProvider = {
        ...unnamed,
        threads: unnamed.threads.map((thread) => (thread === unrouted ? { ...thread, modelProvider: null } : thread))
    };
    assert.doesNotMatch(render("overview", undefined, withoutProvider), /direct, not routed/);
    // The router may hold a summary with no request for a thread it never served.
    const idleSummary = {
        ...unnamed,
        router: [...unnamed.router, { ...unnamed.router[0]!, thread: unrouted.id, requests: 0, providerSequence: [], modelSequence: [] }]
    };
    assert.match(render("overview", undefined, idleSummary), />claude \(direct, not routed\)</);
});

test("the session token card separates new input from cache re-reads", () => {
    const markup = render("overview");
    assert.match(markup, />Total tokens</);
    assert.match(markup, /6,000 new \+ 4,000 cached in \/ 2,000 out/);
});

test("a session no Codex rollout measured reads its tokens from the router's spans, not a zero", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const workerReport = {
        ...base,
        threads: [],
        aggregates: { ...base.aggregates, threadCount: 0, totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
    };
    assert.ok(isSessionDiagnosticsReport(workerReport));
    const span = {
        spanId: "a".repeat(16),
        traceId: "b".repeat(32),
        parentSpanId: null,
        operationName: "chat",
        timestamp: "2026-12-10T19:14:51.770Z",
        durationNs: 10_000_000_000,
        statusCode: "OK" as const,
        provider: "minimax",
        conversationId: null,
        requestedModel: null,
        role: "explorer",
        workspace: null,
        inputTokens: 65_290,
        outputTokens: 71,
        cacheReadInputTokens: 34_816,
        costUsd: 0.0197
    };
    const evidence = (total: number): UsageSessionEvidence => ({
        total,
        limit: 50,
        offset: 0,
        hasMore: false,
        partial: false,
        estimatedCostUsd: 0.0197,
        spans: [span] as unknown as UsageSessionEvidence["spans"],
        toolCalls: { status: "unavailable" },
        providerToolActivity: { status: "not-reported" },
        toolElapsedMs: 5900,
        skillReads: { status: "unavailable" }
    });
    const whole = render("overview", undefined, workerReport, undefined, evidence(1));
    assert.match(whole, /30,474 new \+ 34,816 cached in \/ 71 out/u);
    assert.match(whole, /From the router&#x27;s model-call spans/u);
    assert.doesNotMatch(whole, /0 new \+ 0 cached in \/ 0 out/u);
    // A page that did not load every span says its figure is a lower bound.
    assert.match(render("overview", undefined, workerReport, undefined, evidence(80)), /a lower bound/u);
});

test("model-window router matches are explicitly identified instead of called partial evidence", () => {
    const report = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(report));
    const summary = report.router[0];
    assert.ok(summary);
    const markup = renderToStaticMarkup(
        SessionDiagnosticsView({
            state: {
                scope: { kind: "session", sessionId: DIAGNOSTICS_SESSION_ID },
                sessionId: DIAGNOSTICS_SESSION_ID,
                range: "24H",
                tab: "overview",
                spanOffset: 0,
                spanLimit: 50,
                spanSort: "desc",
                eventsOffset: 0,
                eventsLimit: 50,
                itemsOffset: 0,
                itemsLimit: 50,
                threadId: undefined,
                failureCategory: undefined
            },
            report: {
                ...report,
                router: [{ ...summary, matchedBy: "model-window" }]
            },
            diagnosticsFailure: null,
            spans: null,
            spansFailure: null,
            spanHrefFor: () => "/usage"
        })
    );
    assert.match(markup, /matched by model\/time window/);
    assert.doesNotMatch(markup, /partial evidence/);
});

test("an unknown provider remains visible as a gap in the routed sequence", () => {
    const report = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(report));
    const summary = report.router[0];
    assert.ok(summary);
    const markup = render("overview", undefined, {
        ...report,
        router: [{ ...summary, providerSequence: ["claude", "?", "openai"] }]
    });
    assert.ok(markup.includes('href="/providers/claude"'));
    assert.ok(markup.includes(">Unknown provider</span>"));
    assert.ok(markup.includes('href="/providers/openai"'));
    const requestMarkup = render("requests", undefined, {
        ...report,
        router: [{ ...summary, providerSequence: ["claude", "?", "openai"] }]
    });
    assert.ok(requestMarkup.includes('href="/providers/claude"'));
    assert.ok(requestMarkup.includes(">Unknown provider</span>"));
    assert.ok(requestMarkup.includes('href="/providers/openai"'));
});

test("a thread with no observed provider reads Not observed", () => {
    const report = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(report));
    const state = {
        scope: { kind: "session", sessionId: DIAGNOSTICS_SESSION_ID },
        sessionId: DIAGNOSTICS_SESSION_ID,
        range: "24H",
        tab: "overview",
        spanOffset: 0,
        spanLimit: 50,
        spanSort: "desc",
        eventsOffset: 0,
        eventsLimit: 50,
        itemsOffset: 0,
        itemsLimit: 50,
        threadId: undefined,
        failureCategory: undefined
    } as const satisfies SessionDiagnosticsViewState;
    const [first, ...rest] = report.threads;
    assert.ok(first);
    const markup = renderToStaticMarkup(
        SessionDiagnosticsView({
            state,
            report: {
                ...report,
                threads: [{ ...first, modelProvider: null, model: null }, ...rest],
                router: []
            },
            diagnosticsFailure: null,
            spans: null,
            spansFailure: null,
            spanHrefFor: () => "/usage"
        })
    );
    assert.ok((markup.match(/Unknown/g) ?? []).length >= 2);
});

test("the initial developer prompt is a keyboard-operable inline toggle starting in bytes", () => {
    const markup = render("threads", "01a0ba16-d54c-78f2-9367-3f80e9a8f75f");
    assert.match(markup, /<button[^>]*data-inline-display-toggle="initial-developer-prompt"/);
    assert.match(markup, /type="button"/);
    assert.match(markup, /decoration-dotted/);
    assert.match(markup, /cursor-pointer/);
    assert.match(markup, /data-representation="bytes"[^>]*>1,200 bytes</);
    assert.match(markup, /Activate to show characters\./);
});

test("the inline toggle renders measured values and names the next representation", () => {
    const bytes = { id: "bytes", value: 1200 } as const;
    const chars = { id: "characters", value: null } as const;
    assert.deepEqual(measureRepresentations([bytes, { ...bytes, value: 1 }, chars]), [
        { id: "bytes", text: "1,200 bytes", name: "bytes" },
        { id: "bytes", text: "1 byte", name: "bytes" },
        { id: "characters", text: "Unknown (characters)", name: "characters" }
    ]);
    const markup = renderToStaticMarkup(
        React.createElement(InlineDisplayToggle, {
            label: "Size",
            representations: measureRepresentations([bytes, chars])
        })
    );
    assert.match(markup, /data-representation="bytes"/u);
    assert.match(markup, /aria-label="Size: 1,200 bytes\. Activate to show characters\."/u);
    assert.match(markup, />1,200 bytes<\/button>$/u);
});

test("each thread lists the skills it read and the session lists which threads used each skill", () => {
    const overview = render("overview");
    assert.match(overview, />Skill usage</);
    assert.match(overview, /autodev-session-diagnostics/);
    assert.match(overview, /1 read/);
    assert.match(overview, /ImplementationCoder/);
    const detail = render("threads", "01a0ba16-d54c-78f2-9367-3f80e9a8f75f");
    assert.match(detail, /Skills loaded by root/);
    assert.match(detail, /\/repo\/\.agents\/skills: 2/);
});

test("the session page names the session instead of narrating the lookup that reached it", () => {
    const markup = render("overview");
    // The subject is named.
    assert.match(markup, />Session<\/dt><dd[^>]*>/u);
    // The lookup is not narrated: neither the mechanism that resolved the id
    // nor the id the operator typed, which the search field still holds.
    assert.doesNotMatch(markup, /Matched by/u);
    assert.doesNotMatch(markup, /The session root\./u);
    assert.doesNotMatch(markup, /Resolved from/u);
});

test("SessionDiagnosticsView renders the observed client surface and falls back to Not observed", () => {
    const observed = render("overview");
    // The rollout's engine build is the engine's, never the client's version.
    assert.match(observed, />Codex engine version<\/dt><dd[^>]*>0\.169\.0</);
    assert.doesNotMatch(observed, />CLI version</);
    // The Codex app reports its own build in the request it opens the
    // session with; this session's own record carries none, so it is not
    // observed. The rollout's build stays the engine's own fact.
    assert.match(observed, />App version<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/);
    assert.match(observed, />Client<\/dt><dd[^>]*>Codex app</);

    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const reported = { version: "0.171.0-alpha.13", source: "http_user_agent" } as const;
    const labelled = (clientSurface: NonNullable<typeof base.clientSurface>, clientVersion?: typeof reported): string =>
        render("overview", undefined, { ...base, clientSurface, ...(clientVersion && { clientVersion }) });
    // A terminal client reports its own build as its CLI version.
    for (const surface of ["codex_cli", "codex_exec"] as const) {
        assert.match(labelled(surface, reported), />CLI version<\/dt><dd[^>]*>0\.171\.0-alpha\.13 \(client request User-Agent\)/);
        // A client that reports a build of its own was asked for one and had none.
        assert.match(labelled(surface), />CLI version<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/);
    }
    // An app and an extension report their own build beside their own
    // identifier; a client that reports no build of itself says so.
    assert.match(labelled("codex_desktop"), />App version<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/);
    assert.match(labelled("codex_vscode"), />IDE version<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/);
    assert.match(labelled("claude_code"), />Client version<\/dt><dd[^>]*>Not reported</);
    assert.match(labelled("antigravity_ide"), />IDE version<\/dt><dd[^>]*>Not reported</);
    assert.match(labelled("other"), />Client version<\/dt><dd[^>]*>Not reported</);
    // The app's own reported build is presented as the app's version.
    // The version is read beside the evidence it came from.
    assert.match(labelled("codex_desktop", reported), />App version<\/dt><dd[^>]*>0\.171\.0-alpha\.13 \(client request User-Agent\)/);
    assert.match(labelled("codex_vscode", reported), />IDE version<\/dt><dd[^>]*>0\.171\.0-alpha\.13 \(client request User-Agent\)/);
    assert.match(labelled("codex_desktop"), />Codex engine version<\/dt><dd[^>]*>0\.169\.0</);

    const unobserved = render("overview", undefined, {
        ...base,
        clientSurface: null
    });
    assert.match(unobserved, />Client<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/);
    // A session with no observed client at all is not observed.
    assert.match(unobserved, />Client version<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/);
});

test("a delegated task's header shows the client version the delegating session reported", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const taskReport = {
        ...base,
        scope: {
            kind: "task" as const,
            id: "task-1",
            parentSessionId: DIAGNOSTICS_SESSION_ID,
            workerSession: "worker-session-1",
            startedAt: "2026-12-10T12:00:00.000Z",
            endedAt: "2026-12-10T12:30:00.000Z",
            sharedWorker: false
        },
        clientSurface: "codex_desktop" as const,
        clientVersion: { version: "0.171.0", source: "http_user_agent" as const }
    };
    const markup = render("overview", undefined, taskReport);
    // The task's client is the client that delegated it, and the version is
    // read beside the evidence it came from.
    assert.match(markup, />App version<\/dt><dd[^>]*>0\.171\.0 \(client request User-Agent\)/);
    assert.doesNotMatch(markup, />App version<\/dt><dd[^>]*>Not applicable/);
});

test("UsageFleetDiagnosticsView recent sessions table renders a Client column", () => {
    const scan = fleetScanResponse();
    assert.ok(isSessionFleetScanResponse(scan));
    const unobservedRow = {
        ...scan.sessions[0]!,
        id: "native:chatgpt:recent-session",
        clientSurface: null,
        rolloutCoverage: "not_covered" as const,
        threads: null,
        totalTokens: null,
        inputTokens: null,
        cachedInputTokens: null,
        cacheHitPct: null,
        cacheDrops: null,
        compactions: null,
        maxSkillsLoaded: null,
        toolFailures: null,
        preToolUseBlocks: null,
        topFailureCategory: null,
        routerRequests: 1,
        routerFailures: 0,
        routerSkipped: {},
        providers: { claude: 1 },
        delegation: {
            ...scan.sessions[0]!.delegation,
            coverage: "not_covered" as const,
            delegationCalls: null,
            delegationCallsByTool: {},
            taskWatchCalls: null,
            orchestratorMcpCalls: null,
            inlineMcpCalls: null
        }
    };
    const markup = renderToStaticMarkup(
        UsageFleetDiagnosticsView({
            view: "sessions",
            range: "24H",
            scan: { ...scan, sessions: [scan.sessions[0]!, unobservedRow], totals: { ...scan.totals, sessions: 2, routerSessionsObserved: 2 } },
            scanFailure: null,
            hooks: null,
            hooksFailure: null,
            hooksSinceDays: 7
        })
    );
    assert.match(markup, />Client</);
    assert.match(markup, />Codex app</);
    assert.match(markup, />Unknown</);
    assert.match(markup, /1\/2 with rollouts/u);
    assert.match(markup, />Recorded tasks</u);
});

test("UsageFleetDiagnosticsView hooks view renders complete, partial, and missing coverage", () => {
    const complete = hookDenialsResponse();
    assert.ok(isSessionHookDenialsResponse(complete));
    const completeMarkup = renderToStaticMarkup(
        UsageFleetDiagnosticsView({
            view: "hooks",
            range: "24H",
            scan: null,
            scanFailure: null,
            hooks: complete,
            hooksFailure: null,
            hooksSinceDays: 7
        })
    );
    assert.match(completeMarkup, />Coverage</u);
    assert.match(completeMarkup, />Complete</u);
    assert.doesNotMatch(completeMarkup, /Partial hook-denial coverage/u);

    const partial = {
        ...complete,
        summary: {
            ...complete.summary,
            coverage: {
                status: "partial" as const,
                fileBytes: 100_000,
                startOffset: 35_000,
                endOffset: 100_000,
                scannedBytes: 65_000,
                oversizedLines: 2,
                reasons: ["byte_budget" as const, "oversized_line" as const]
            }
        }
    };
    assert.ok(isSessionHookDenialsResponse(partial));
    const partialMarkup = renderToStaticMarkup(
        UsageFleetDiagnosticsView({
            view: "hooks",
            range: "24H",
            scan: null,
            scanFailure: null,
            hooks: partial,
            hooksFailure: null,
            hooksSinceDays: 7
        })
    );
    assert.match(partialMarkup, />Partial</u);
    assert.match(partialMarkup, /Partial hook-denial coverage/u);
    assert.match(partialMarkup, /byte_budget, oversized_line/u);

    const missing = {
        ...complete,
        summary: {
            ...complete.summary,
            totalLines: 0,
            preToolUseDenials: 0,
            coverage: {
                status: "missing" as const,
                fileBytes: 0,
                startOffset: 0,
                endOffset: 0,
                scannedBytes: 0,
                oversizedLines: 0,
                reasons: []
            }
        }
    };
    assert.ok(isSessionHookDenialsResponse(missing));
    const missingMarkup = renderToStaticMarkup(
        UsageFleetDiagnosticsView({
            view: "hooks",
            range: "24H",
            scan: null,
            scanFailure: null,
            hooks: missing,
            hooksFailure: null,
            hooksSinceDays: 7
        })
    );
    assert.match(missingMarkup, />Log missing</u);
    assert.match(missingMarkup, /No hooks\.log file found/u);
});

test("SessionDiagnosticsView renders ACP pin provider/model attribution directly and lists ACP session pins", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const summary = base.router[0]!;
    const pinnedReport = {
        ...base,
        acpPins: [
            {
                sessionId: "child-worker-1",
                parentSessionId: `local:orchestrator:repo:${DIAGNOSTICS_SESSION_ID}`,
                acpSessionId: summary.thread,
                role: "worker",
                provider: "claude",
                model: "claude-sonnet-4-5",
                reasoningEffort: "high",
                transport: "acp" as const,
                cwd: "/repo",
                createdAt: "2026-11-27T10:00:00.000Z",
                updatedAt: "2026-11-27T10:00:05.000Z",
                closedAt: null
            }
        ],
        router: [
            {
                ...summary,
                matchedBy: "acp-pin" as const,
                pinSessionId: "child-worker-1",
                pinRole: "worker",
                pinTransport: "acp" as const,
                providerSequence: ["claude"],
                modelSequence: ["claude-sonnet-4-5"]
            }
        ]
    };
    assert.ok(isSessionDiagnosticsReport(pinnedReport));
    const overview = render("overview", undefined, pinnedReport);
    assert.match(overview, /ACP session pins/u);
    assert.match(overview, /child-worker-1/u);
    assert.match(overview, />claude</u);
    assert.doesNotMatch(overview, /claude \(matched by/u);

    const requests = render("requests", undefined, pinnedReport);
    assert.match(requests, />acp-pin</u);
});

test("a session page carries no machine-wide bridge log warning", () => {
    // The bridge log tails are the machine's, not the session's: every session
    // used to be told that the machine's bridge logs reported problems. The
    // session's own provider failures are the router failures.
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    for (const tab of ["overview", "failures"]) {
        const markup = render(tab, undefined, base);
        assert.doesNotMatch(markup, /bridge log/iu);
        assert.doesNotMatch(markup, /reported problems in the observed tail/iu);
    }
    const failures = render("failures", undefined, base);
    assert.match(failures, />Router failures</u);
});

test("a session with no recorded observation says so quietly instead of raising a warning", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const markup = render("overview", undefined, { ...base, found: false, threads: [], router: [] });
    assert.match(markup, /<p class="text-sm text-fg-muted" role="status">Nothing was recorded for this session ID\.<\/p>/u);
    assert.doesNotMatch(markup, /No rollout or retained native lifecycle observation matched this session ID/u);
});

test("child session overview identifies the exact worker model instead of the native parent model", () => {
    const base = sessionDiagnosticsReport();
    const child = {
        sessionId: "child-worker-e9785d93",
        parentSessionId: "native:chatgpt:aaaaaaaaaaaaaaaaaaaaaaaa",
        acpSessionId: "minimax-session",
        role: "worker",
        provider: "minimax",
        model: "MiniMax-M3",
        servedModel: "MiniMax-M3.1-Flash",
        reasoningEffort: null,
        transport: "acp" as const,
        cwd: "/repo",
        createdAt: "2026-11-27T10:00:00.000Z",
        updatedAt: "2026-11-27T10:00:05.000Z",
        closedAt: null
    };
    const report = {
        ...base,
        requestedId: child.sessionId,
        acpPins: [{ ...child, sessionId: "child-sibling", model: "other-model", servedModel: "other-model" }, child],
        nativeSession: {
            startedAt: null,
            lastObservedAt: child.updatedAt,
            endedAt: null,
            model: null,
            workspace: "repo"
        }
    };
    const markup = render("overview", undefined, report);
    const parentIndex = markup.indexOf("Parent native session");
    const header = markup.slice(0, parentIndex === -1 ? markup.length : parentIndex);
    assert.match(header, />Worker provider</u);
    assert.match(header, />minimax</u);
    assert.match(header, />Allocated model</u);
    assert.match(header, />MiniMax-M3</u);
    assert.match(header, />Provider-confirmed model</u);
    assert.match(header, />MiniMax-M3\.1-Flash</u);
    assert.doesNotMatch(header, /other-model/u);
    assert.match(markup, /Parent native session/u);
});

test("a managed worker's page states the worker's own evidence, never its parent's", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const pin = {
        sessionId: "child-worker-own",
        parentSessionId: "native:chatgpt:aaaaaaaaaaaaaaaaaaaaaaaa",
        acpSessionId: "worker-acp",
        role: "worker",
        provider: "lattice",
        model: "deepseek-v4.1-flash",
        servedModel: "deepseek-v4.1-flash",
        reasoningEffort: null,
        transport: "acp" as const,
        cwd: "/worker-project",
        createdAt: "2026-12-30T14:40:00.000Z",
        updatedAt: "2026-12-30T14:54:31.000Z",
        closedAt: null
    };
    const report = {
        ...base,
        requestedId: pin.sessionId,
        threads: [],
        aggregates: { ...base.aggregates, threadCount: 0, turnsTotal: 0 },
        acpPins: [pin],
        nativeSession: {
            startedAt: "2026-12-29T01:00:00.000Z",
            lastObservedAt: "2026-12-30T20:00:00.000Z",
            endedAt: null,
            lastEvent: "tool_stop",
            model: null,
            workspace: "ParentProject"
        }
    };
    const markup = render("overview", undefined, report);
    const header = markup.slice(0, markup.indexOf("Parent native session"));
    assert.match(header, /2026-12-30T14:40:00/u, "the worker's own start");
    assert.match(header, /2026-12-30T14:54:31/u, "the worker's own last activity");
    assert.doesNotMatch(header, /2026-12-29T01:00:00|2026-12-30T20:00:00|ParentProject|No tool call in flight/u);
    assert.doesNotMatch(markup, /are unavailable/u, "the parent's missing transcript is not the worker's");
    assert.match(markup, />Session tokens</u, "the worker's token evidence has its panel");
    assert.doesNotMatch(markup, />Context, prompts and tools</u, "rollout counts are not shown as zeros");

    // The checkout panel reads the worker's own directory too, never the parent's.
    const checkout = { checkoutId: "checkout_worker", checkoutRoot: pin.cwd, branch: "main", identityKind: "git" as const };
    const located = render("overview", undefined, report, undefined, null, null, {
        readOnly: true,
        status: "available",
        projects: [{ projectId: "project_worker", configuredWorkspaceIds: [], repositoryIds: [], checkouts: [checkout] }]
    });
    assert.match(located, /data-observed-project-state="matched"/u);
    assert.match(located, /data-observed-checkout="checkout_worker"/u);
    const closed = render("overview", undefined, { ...report, acpPins: [{ ...pin, closedAt: "2026-12-30T14:55:00.000Z" }] });
    assert.match(closed, /2026-12-30T14:55:00/u);
    assert.match(closed, /Ended/u);
});

test("a ChatGPT session's header shows its observed activity instead of an unreported start, end or CLI", () => {
    const base = sessionDiagnosticsReport();
    const firstObservedAt = "2026-12-09T17:31:26.000Z";
    const report = {
        ...base,
        threads: [],
        clientSurface: "chatgpt" as const,
        nativeSession: {
            firstObservedAt,
            startedAt: null,
            lastObservedAt: "2026-12-09T17:43:39.000Z",
            endedAt: null,
            lastEvent: "tool_stop",
            model: null,
            workspace: "AutoDev"
        }
    };
    const markup = render("overview", undefined, report);
    const header = markup.slice(0, markup.indexOf("Native session"));
    // The label and the value are read as text: the markup between them is
    // tags, and a regex over "a label, then some tags, then a value" is the
    // nested-quantifier shape `security/detect-unsafe-regex` refuses.
    const headerText = header.replaceAll(/<[^>]*>/gu, " ").replaceAll(/\s+/gu, " ");
    assert.match(header, /First activity/u);
    assert.match(header, /2026-12-09T17:31:26/u);
    assert.match(header, /Last activity; no end reported/u);
    assert.match(header, /2026-12-09T17:43:39/u);
    assert.match(headerText, /Threads Not applicable/u);
    assert.match(headerText, /Client version Not applicable/u);
    assert.match(headerText, /No tool call in flight/u);
});

test("a Codex app session reads its activity from its rollout, not from the one hook that fired at its start", () => {
    const base = sessionDiagnosticsReport() as unknown as SessionDiagnosticsReport;
    const hookFiredAt = "2026-11-10T11:59:00.000Z";
    const report = {
        ...base,
        acpPins: [],
        nativeSession: {
            startedAt: hookFiredAt,
            lastObservedAt: hookFiredAt,
            endedAt: null,
            lastEvent: "session_start",
            model: null,
            workspace: "AutoDev"
        },
        live: {
            router: { reachable: false, canonicalLiveCount: null, byState: null, liveByRole: null, startedAt: null },
            processes: [],
            services: [],
            drift: null,
            openThreads: [{ id: base.threads[0]!.id, modified: "2026-11-10T12:05:00.000Z" }]
        }
    };
    const markup = render("overview", undefined, report as unknown as Record<string, unknown>);
    const header = markup.slice(0, markup.indexOf("Native session"));
    const lastRecorded = base.threads.map(({ end }) => end ?? "").reduce((latest, end) => (end > latest ? end : latest));
    assert.ok(header.includes(lastRecorded), `the header names ${lastRecorded}`);
    assert.match(header, /Last activity; no end reported/u);
    assert.match(header, /Open turn/u);
});

test("native turn rows leave an unreported duration not observed", () => {
    const turnKey = "native-turn-without-duration";
    const report = {
        ...sessionDiagnosticsReport(),
        threads: [],
        clientSurface: "chatgpt" as const,
        nativeSession: {
            startedAt: null,
            lastObservedAt: "2026-12-10T12:00:00.000Z",
            endedAt: null,
            model: null,
            workspace: null,
            observedTurns: [
                {
                    turnKey,
                    startedAt: "2026-12-10T11:59:00.000Z",
                    endedAt: "2026-12-10T12:00:00.000Z",
                    durationMs: null,
                    interTurnMs: null,
                    outcome: "completed" as const,
                    goalId: null,
                    continuationDispatchId: null,
                    observedAt: "2026-12-10T12:00:00.000Z"
                }
            ]
        }
    };
    const markup = render("threads", undefined, report);
    const turnPosition = markup.indexOf(turnKey);
    const rowStart = markup.lastIndexOf("<tr", turnPosition);
    const rowEnd = markup.indexOf("</tr>", turnPosition);
    assert.ok(rowStart !== -1 && rowEnd > rowStart);
    const row = markup.slice(rowStart, rowEnd);
    const cells = row
        .split(/<td[^>]*>/u)
        .slice(1)
        .map((cell) => {
            const cellEnd = cell.indexOf("</td>");
            return cellEnd === -1 ? "" : cell.slice(0, cellEnd);
        });
    assert.match(cells[3] ?? "", /Unknown/u);
    assert.doesNotMatch(row, /nulls/u);
});

test("a native session whose last tool_start is still being renewed reads as a tool call in flight", () => {
    const base = sessionDiagnosticsReport();
    const report = {
        ...base,
        threads: [],
        clientSurface: "chatgpt" as const,
        nativeSession: {
            firstObservedAt: new Date(Date.now() - 60_000).toISOString(),
            startedAt: null,
            lastObservedAt: new Date(Date.now() - 5000).toISOString(),
            endedAt: null,
            lastEvent: "tool_start",
            model: null,
            workspace: "AutoDev"
        }
    };
    assert.match(render("overview", undefined, report), /Tool call in flight/u);
});

test("an OpenCLI worker reports its conversation and names the fields its browser transport never reports", () => {
    const base = sessionDiagnosticsReport();
    const child = {
        sessionId: "child-worker-opencli",
        parentSessionId: "native:chatgpt:aaaaaaaaaaaaaaaaaaaaaaaa",
        acpSessionId: null,
        opencliConversationId: "6938f1a2-0000-8000-8000-000000000001",
        role: "worker",
        provider: "opencli-chatgpt",
        model: "opencli-chatgpt-fast",
        servedModel: null,
        reasoningEffort: null,
        transport: "opencli" as const,
        cwd: "/repo",
        createdAt: "2026-12-10T10:00:00.000Z",
        updatedAt: "2026-12-10T10:00:05.000Z",
        closedAt: null
    };
    const report = {
        ...base,
        requestedId: child.sessionId,
        clientSurface: "chatgpt" as const,
        acpPins: [child],
        nativeSession: { startedAt: null, lastObservedAt: child.updatedAt, endedAt: null, model: null, role: "orchestrator", workspace: "repo" }
    };
    const overview = render("overview", undefined, report);
    assert.match(overview, />Provider-confirmed model<\/dt><dd[^>]*>Not reported \(browser transport\)</u);
    assert.match(overview, />Model<\/dt><dd[^>]*>Not reported by ChatGPT</u);
    assert.match(overview, />Role<\/dt><dd[^>]*>.*?Orchestrator/u);
    const markup = ["overview", "children", "threads", "router"].map((tab) => render(tab, undefined, report)).join("");
    assert.match(markup, /Transport session/u);
    assert.match(markup, /6938f1a2-0000-8000-8000-000000000001/u);
    // The Runtime starts each pin at null and records the conversation once a
    // turn completes, so null is a fact; only a pre-field record is unobserved.
    const unfinished = render("children", undefined, { ...report, acpPins: [{ ...child, opencliConversationId: null }] });
    assert.match(unfinished, /No completed turn/u);
    const { opencliConversationId: _omitted, ...predating } = child;
    assert.doesNotMatch(render("children", undefined, { ...report, acpPins: [predating] }), /No completed turn/u);
});

test("SessionDiagnosticsView distinguishes unavailable, empty and partial linked goal evidence", () => {
    const base = sessionDiagnosticsReport();
    const unavailable = render("overview", undefined, { ...base, linkedGoalsStatus: "unavailable" });
    assert.match(unavailable, /Goal association evidence is unavailable\./u);

    const observedEmpty = render("overview", undefined, { ...base, linkedGoalsStatus: "observed" });
    assert.match(observedEmpty, /No associated goal was recorded\./u);

    const goalId = "01900000-0000-7000-8000-000000000001";
    const partial = render("overview", undefined, {
        ...base,
        linkedGoalsStatus: "partial",
        linkedGoals: [
            {
                goalId,
                status: null,
                workspace: null,
                progressPercent: null,
                stopCode: null,
                createdAt: null,
                updatedAt: null,
                budget: {
                    continuationsDispatched: null,
                    maxContinuations: null,
                    activeElapsedMs: null,
                    maxWallTimeMinutes: null,
                    consecutiveNoProgress: null,
                    maxNoProgressContinuations: null
                },
                latestAttemptObserved: null,
                latestAttempt: null,
                verificationChecks: null
            }
        ]
    });
    assert.match(partial, /Some goal records could not be read\./u);
    assert.match(partial, /Continuation status: Unknown/u);
    const goalPosition = partial.indexOf(goalId);
    const rowStart = partial.lastIndexOf("<tr", goalPosition);
    const rowEnd = partial.indexOf("</tr>", goalPosition);
    assert.ok(rowStart !== -1 && rowEnd > rowStart);
    const goalRow = partial.slice(rowStart, rowEnd);
    const cells = goalRow
        .split(/<td[^>]*>/u)
        .slice(1)
        .map((cell) => {
            const cellEnd = cell.indexOf("</td>");
            return cellEnd === -1 ? "" : cell.slice(0, cellEnd);
        });
    assert.equal(cells.length, 8);
    for (const cell of cells.slice(1)) assert.match(cell, /Unknown/u);
    assert.doesNotMatch(goalRow, /null%|>null</u);
});

test("SessionDiagnosticsView shows session-scoped goal MCP calls with honest unavailable, zero and limit states", () => {
    const base = sessionDiagnosticsReport();
    const goalIds = Array.from({ length: 13 }, (_, index) => `01900000-0000-7000-8000-${String(index + 1).padStart(12, "0")}`);
    const makeGoal = (goalId: string) => ({
        goalId,
        status: null,
        workspace: null,
        progressPercent: null,
        stopCode: null,
        createdAt: null,
        updatedAt: null,
        budget: {
            continuationsDispatched: null,
            maxContinuations: null,
            activeElapsedMs: null,
            maxWallTimeMinutes: null,
            consecutiveNoProgress: null,
            maxNoProgressContinuations: null
        },
        latestAttemptObserved: null,
        latestAttempt: null,
        verificationChecks: null
    });
    const entries = new Map<string, SessionLinkedGoalMcpUsageEntry>();
    for (const goalId of goalIds.slice(0, 12)) {
        entries.set(goalId, { evidence: { status: "unavailable" }, unavailableMessage: "OpenLIT Usage is not configured." });
    }
    entries.set(goalIds[0]!, {
        evidence: {
            status: "observed",
            partial: true,
            calls: 5,
            diagnosticCalls: 1,
            operationCalls: 2,
            unclassifiedCalls: 2,
            errors: 1
        },
        unavailableMessage: null
    });
    entries.set(goalIds[2]!, {
        evidence: {
            status: "observed",
            partial: false,
            calls: 0,
            diagnosticCalls: 0,
            operationCalls: 0,
            unclassifiedCalls: 0,
            errors: 0
        },
        unavailableMessage: null
    });
    const markup = render("overview", undefined, { ...base, linkedGoalsStatus: "observed", linkedGoals: goalIds.map(makeGoal) }, undefined, null, {
        entries,
        unqueriedGoals: 1
    });
    assert.match(markup, /MCP calls in session/u);
    assert.match(markup, /Goal MCP calls are matched to this session and the selected time range\./u);
    assert.match(markup, /At least 5 calls/u);
    assert.match(markup, /At least 2 operations/u);
    assert.match(markup, /At least 1 diagnostics/u);
    assert.match(markup, /At least 2 unclassified/u);
    assert.match(markup, /At least 1 errors/u);
    assert.match(markup, /OpenLIT Usage is not configured\./u);
    assert.match(markup, /0 calls/u);
    assert.match(markup, /Not queried \(per-page limit\)/u);
    assert.match(markup, /1 linked goal MCP summary read\(s\) were skipped at the per-page limit\./u);
});

test("SessionDiagnosticsView displays goal budget, continuation settlement and verification counts", () => {
    const base = sessionDiagnosticsReport();
    const goalId = "01900000-0000-7000-8000-000000000004";
    const markup = render("overview", undefined, {
        ...base,
        linkedGoalsStatus: "observed",
        linkedGoals: [
            {
                goalId,
                status: "blocked",
                workspace: "AutoDev",
                progressPercent: 60,
                stopCode: "provider_quota_or_rate_limit",
                createdAt: "2026-12-10T11:00:00.000Z",
                updatedAt: "2026-12-10T12:05:00.000Z",
                budget: {
                    continuationsDispatched: 2,
                    maxContinuations: 8,
                    activeElapsedMs: 450_000,
                    maxWallTimeMinutes: 30,
                    consecutiveNoProgress: 1,
                    maxNoProgressContinuations: 3
                },
                latestAttemptObserved: true,
                latestAttempt: {
                    status: "acknowledged",
                    mode: "automatic",
                    requestedAt: "2026-12-10T12:01:00.000Z",
                    claimedAt: "2026-12-10T12:01:05.000Z",
                    settledAt: "2026-12-10T12:01:15.000Z",
                    deliveryEvidence: "observed_turn"
                },
                liveness: {
                    waitReason: "transport_suspended",
                    nextRecoveryAction: "re_enroll_saved_conversation",
                    pendingSince: "2026-12-10T12:01:00.000Z",
                    lastObservedAt: "2026-12-10T12:05:00.000Z",
                    lastSettlementAt: null,
                    overdue: true
                },
                verificationChecks: {
                    total: 2,
                    passed: 1,
                    failed: 1,
                    pending: 0,
                    interrupted: 0,
                    unavailable: 0,
                    unknown: 0,
                    blocked: 0,
                    stale: 1
                }
            }
        ]
    });
    assert.match(markup, /AutoDev/u);
    assert.match(markup, /Continuations 2 \/ 8/u);
    assert.match(markup, /Active 7m 30s \/ 30 min/u);
    assert.match(markup, /No progress 1 \/ 3/u);
    assert.match(markup, /acknowledged · automatic/u);
    assert.match(markup, /Continuation wait: transport suspended/u);
    assert.match(markup, /Next recovery: re enroll saved conversation/u);
    assert.match(markup, /Overdue/u);
    assert.match(markup, /observed turn/u);
    assert.match(markup, /1 passed · 1 failed/u);
    assert.match(markup, /1 stale/u);
    assert.match(markup, /provider quota or rate limit/u);
});

test("SessionDiagnosticsView keeps native turn coverage and measured duration states distinct", () => {
    const base = sessionDiagnosticsReport();
    const observedEmpty = render("threads", undefined, {
        ...base,
        clientSurface: "chatgpt",
        nativeSession: {
            startedAt: null,
            lastObservedAt: "2026-12-10T12:00:00.000Z",
            endedAt: null,
            model: null,
            workspace: null,
            observedTurnsStatus: "observed",
            observedTurns: []
        }
    });
    assert.match(observedEmpty, /No assistant turn was recorded in the browser/u);

    const missingDuration = render("threads", undefined, {
        ...base,
        clientSurface: "chatgpt",
        nativeSession: {
            startedAt: null,
            lastObservedAt: "2026-12-10T12:00:00.000Z",
            endedAt: null,
            model: null,
            workspace: null,
            observedTurnsStatus: "observed",
            observedTurns: [
                {
                    turnKey: "turn-missing-duration",
                    startedAt: "2026-12-10T11:59:00.000Z",
                    endedAt: "2026-12-10T12:00:00.000Z",
                    durationMs: null,
                    interTurnMs: null,
                    outcome: "completed",
                    goalId: null,
                    continuationDispatchId: null,
                    observedAt: "2026-12-10T12:00:00.000Z"
                }
            ]
        }
    });
    const turnPosition = missingDuration.indexOf("turn-missing-duration");
    const rowStart = missingDuration.lastIndexOf("<tr", turnPosition);
    const rowEnd = missingDuration.indexOf("</tr>", turnPosition);
    assert.ok(rowStart !== -1 && rowEnd > rowStart);
    const turnRow = missingDuration.slice(rowStart, rowEnd);
    assert.match(turnRow, /Unknown/u);
    assert.doesNotMatch(turnRow, />0s</u);
});

test("delegated child usage measured only over a browser transport names it instead of reading Not observed", () => {
    const child = {
        sessionId: "child-worker-opencli",
        role: "worker",
        provider: "opencli-chatgpt",
        model: "opencli-chatgpt-fast",
        transport: "opencli",
        available: true,
        partial: false,
        spanCount: 6,
        modelRequests: 6,
        inputTokens: null,
        outputTokens: null,
        cacheReadInputTokens: null,
        estimatedCostUsd: null
    };
    const summary = {
        totalChildren: 1,
        observedChildren: 1,
        unavailableChildren: 0,
        partial: false,
        modelRequests: 6,
        inputTokens: null,
        outputTokens: null,
        cacheReadInputTokens: null,
        estimatedCostUsd: null,
        isBrowserTransportOnly: true,
        children: [child]
    };
    const markupFor = (childUsage: typeof summary) =>
        renderToStaticMarkup(
            SessionDiagnosticsView({
                state: {
                    scope: { kind: "session", sessionId: DIAGNOSTICS_SESSION_ID },
                    sessionId: DIAGNOSTICS_SESSION_ID,
                    range: "24H",
                    tab: "overview",
                    spanOffset: 0,
                    spanLimit: 50,
                    spanSort: "desc",
                    eventsOffset: 0,
                    eventsLimit: 50,
                    itemsOffset: 0,
                    itemsLimit: 50,
                    threadId: undefined,
                    failureCategory: undefined
                },
                report: sessionDiagnosticsReport() as never,
                diagnosticsFailure: null,
                spans: null,
                spansFailure: null,
                childUsage,
                spanHrefFor: () => "/usage"
            })
        );
    const browserOnly = markupFor(summary);
    assert.match(browserOnly, /Child input tokens/u);
    // Input, cache reads, output, total and cost.
    assert.equal(browserOnly.match(/Not reported \(browser transport\)/gu)?.length, 5);
    // A child on another transport that reported nothing is still a gap.
    assert.doesNotMatch(markupFor({ ...summary, isBrowserTransportOnly: false }), /Not reported \(browser transport\)/u);
});

test("delegated task overview and failure tables share task and role links", () => {
    const base = sessionDiagnosticsReport();
    const task = {
        taskId: "task-shared-identity-columns",
        coordinatorSession: "chatgpt:orchestrator:AutoDev:conversation",
        groupId: null,
        role: "schema-validator",
        agent: null,
        status: "completed" as const,
        workspace: "AutoDev",
        workerSession: "child-validator-0000aaaa",
        createdAt: "2026-12-08T13:50:00.000Z",
        updatedAt: "2026-12-08T13:51:00.000Z",
        goalId: null
    };
    const overview = render("overview", undefined, { ...base, delegatedTasks: [task] });
    const failures = render("failures", undefined, {
        ...base,
        delegatedTasks: [{ ...task, status: "failed" as const }]
    });

    for (const markup of [overview, failures]) {
        assert.ok(markup.includes('data-column-header="taskId"'));
        assert.ok(markup.includes('data-column-header="role"'));
        assert.ok(markup.includes("task-shared-identity-columns"));
        assert.ok(markup.includes("/agents/schema-validator"));
    }
});

test("a delegated task that recorded provenance without a goal reads No goal, not Not observed", () => {
    const base = sessionDiagnosticsReport();
    assert.ok(isSessionDiagnosticsReport(base));
    const task = {
        taskId: "task-no-goal-1",
        coordinatorSession: "chatgpt:orchestrator:AutoDev:conversation",
        groupId: null,
        role: "validator",
        agent: null,
        status: "completed",
        workspace: "AutoDev",
        workerSession: "child-validator-0000aaaa",
        createdAt: "2026-12-08T13:50:00.000Z",
        updatedAt: "2026-12-08T13:51:00.000Z",
        goalId: null
    };
    const withGoalCell = (provenanceRecorded: boolean | undefined) =>
        ["overview", "children", "threads"]
            .map((tab) =>
                render(tab, undefined, {
                    ...base,
                    delegatedTasks: [{ ...task, ...(provenanceRecorded !== undefined && { provenanceRecorded }) }]
                })
            )
            .join("");
    assert.match(withGoalCell(true), />No goal</u);
    assert.doesNotMatch(withGoalCell(undefined), />No goal</u);
});

test("native session summary renders observed provider and never infers an unknown provider from model", () => {
    const base = sessionDiagnosticsReport();
    const report = {
        ...base,
        threads: [],
        router: [],
        clientSurface: "claude_code" as const,
        nativeSession: {
            startedAt: null,
            lastObservedAt: new Date().toISOString(),
            endedAt: null,
            model: "fixture-model",
            workspace: "fixture"
        }
    };
    const summaryText = (markup: string) => markup.replaceAll(/<[^>]*>/gu, " ").replaceAll(/\s+/gu, " ");
    const unknown = summaryText(render("overview", undefined, report));
    assert.match(unknown, /Provider – Unknown/u);
    const observed = summaryText(
        render("overview", undefined, { ...report, nativeSession: { ...report.nativeSession, provider: "fixture-provider" } })
    );
    assert.match(observed, /Provider fixture-provider/u);
});

const CLAUDE_NATIVE_ID = "native:claude_code:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function emptyNativeTurnSegment(index: number, origin: NativeTurnOrigin, boundary: NativeTurnBoundary): NativeTurnSegment {
    return {
        index,
        origin,
        boundary,
        startedAt: null,
        firstRequestAt: null,
        lastRequestAt: null,
        provider: null,
        models: [],
        requests: 0,
        successfulRequests: 0,
        apiErrorRequests: 0,
        unknownOutcomeRequests: 0,
        usage: {
            coverage: "unavailable",
            completeRequests: 0,
            input: { observedRequests: 0, tokens: null },
            cacheReadInput: { observedRequests: 0, tokens: null },
            cacheCreationInput: { observedRequests: 0, tokens: null },
            output: { observedRequests: 0, tokens: null },
            totalTokens: null
        },
        operations: {
            coverage: "unavailable",
            totalOperations: 0,
            conflictingOperations: 0,
            unidentifiedOperations: 0,
            byCategory: {
                file_read: 0,
                file_write: 0,
                shell: 0,
                search: 0,
                web: 0,
                mcp: 0,
                agent: 0,
                planning: 0,
                other: 0
            }
        }
    };
}

function nativeTranscriptFixture(): NativeTranscriptEvidence {
    const origins: NativeTurnOrigin[] = [
        ...Array.from({ length: 37 }, () => "human" as const),
        ...Array.from({ length: 24 }, () => "host_synthetic" as const),
        ...Array.from({ length: 9 }, () => "task_notification" as const),
        "peer",
        ...Array.from({ length: 3 }, () => "unknown" as const)
    ];
    const segments = origins.map((origin, index) =>
        emptyNativeTurnSegment(index, origin, index === origins.length - 1 ? "open" : "ended_by_next_start")
    );
    return {
        source: "claude_project_transcript",
        status: "observed",
        firstRecordedAt: "2026-12-27T03:00:00.000Z",
        lastRecordedAt: "2026-12-27T03:01:00.000Z",
        requests: {
            coverage: "observed",
            assistantRows: 1699,
            requests: 851,
            successfulRequests: 848,
            apiErrorRequests: 3,
            unknownOutcomeRequests: 0,
            repeatedRequestRows: 848,
            conflictingPairs: 0,
            unidentifiedRows: 0,
            usage: {
                coverage: "observed",
                completeRequests: 851,
                input: { observedRequests: 851, tokens: 1702 },
                cacheReadInput: { observedRequests: 851, tokens: 0 },
                cacheCreationInput: { observedRequests: 851, tokens: 851 },
                output: { observedRequests: 851, tokens: 2553 },
                totalTokens: 5106
            }
        },
        userEvents: {
            coverage: "observed",
            userRows: 984,
            events: 984,
            repeatedUserRows: 0,
            conflictingRows: 0,
            unidentifiedRows: 0,
            toolResultContinuations: 910,
            humanStarts: 37,
            hostSyntheticStarts: 24,
            taskNotificationStarts: 9,
            peerStarts: 1,
            unknownStarts: 3
        },
        host: {
            entrypoint: "claude-desktop",
            clientPlatform: "desktop_app",
            transcriptVersions: ["2.1.353", "2.1.358"],
            desktopAppVersion: null
        },
        turns: {
            coverage: "partial",
            totalStarts: origins.length,
            truncated: false,
            unattributedRequests: 851,
            segments
        }
    };
}

function nativeTranscriptReport(transcript: NativeTranscriptEvidence) {
    const base = sessionDiagnosticsReport();
    return {
        ...base,
        requestedId: CLAUDE_NATIVE_ID,
        rootSessionId: CLAUDE_NATIVE_ID,
        scope: { kind: "session", id: CLAUDE_NATIVE_ID },
        clientSurface: "claude_code",
        threads: [],
        router: [],
        acpPins: [],
        delegatedTasks: [],
        peerRequests: [],
        linkedGoals: [],
        changeAttribution: undefined,
        aggregates: {
            ...(base.aggregates as Record<string, unknown>),
            threadCount: 0,
            turnsTotal: 0,
            turnsByOutcome: {},
            totalTokens: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            toolCallsCoverage: "not_covered",
            toolCallsTotal: null,
            toolCallsByName: {},
            toolFailuresTotal: 0,
            toolFailuresByCategory: {},
            routerRequests: 0,
            byProvider: {}
        },
        delegation: {
            ...(base.delegation as Record<string, unknown>),
            coverage: "not_covered",
            delegationCalls: null,
            delegationCallsByTool: {},
            taskWatchCalls: null,
            orchestratorMcpCalls: null,
            inlineMcpCalls: null,
            tasks: []
        },
        nativeSession: {
            startedAt: null,
            lastObservedAt: "2026-12-27T03:01:00.000Z",
            endedAt: null,
            model: "fixture-model",
            workspace: "fixture",
            transcript
        }
    };
}

function nativeViewText(markup: string): string {
    return markup.replaceAll(/<[^>]*>/gu, " ").replaceAll(/\s+/gu, " ");
}

test("Antigravity invocation evidence shows session-level tool counts and unavailable tokens", () => {
    const invocationEvidence: NativeInvocationEvidence = {
        source: "antigravity_hooks",
        coverage: "observed",
        totalStarts: 1,
        unmatchedEnds: 0,
        truncated: false,
        operations: {
            coverage: "observed",
            totalOperations: 1,
            conflictingOperations: 0,
            unidentifiedOperations: 0,
            byCategory: {
                file_read: 0,
                file_write: 0,
                shell: 1,
                search: 0,
                web: 0,
                mcp: 0,
                agent: 0,
                planning: 0,
                other: 0
            }
        },
        segments: [
            {
                index: 0,
                boundary: "ended_by_post_invocation",
                startedAt: "2026-12-27T03:00:00.000Z",
                endedAt: "2026-12-27T03:00:01.000Z",
                model: "gemini-3-pro"
            }
        ]
    };
    const base = sessionDiagnosticsReport();
    const report = {
        ...base,
        clientSurface: "antigravity_ide" as const,
        nativeSession: {
            startedAt: null,
            lastObservedAt: "2026-12-27T03:00:01.000Z",
            endedAt: null,
            model: "gemini-3-pro",
            workspace: null,
            invocationEvidence
        }
    };

    const text = nativeViewText(render("overview", undefined, report));
    assert.match(text, /Antigravity model invocations and tool activity/u);
    assert.match(text, /Invocation starts 1/u);
    assert.match(text, /Unmatched invocation ends 0/u);
    assert.match(text, /Tool operations Tool operations started: 1/u);
    assert.match(text, /Operation categories: shell: 1/u);
    assert.match(text, /Token usage Not reported by hooks/u);
    assert.match(text, /These are model invocations, not human turns/u);
    assert.match(text, /Model: gemini-3-pro ?; started: 2026-12-27 03:00:00 UTC ?; ended: 2026-12-27 03:00:01 UTC/u);
});

test("native Claude usage presents deduplicated provider requests, actual token evidence and separate user events", () => {
    const report = nativeTranscriptReport(nativeTranscriptFixture());
    for (const tab of ["overview", "threads"]) {
        const markup = render(tab, undefined, report);
        const text = nativeViewText(markup);
        assert.match(text, /Native Claude Desktop usage/u);
        assert.match(text, /Provider requests 851/u);
        assert.match(text, /Terminal responses without API error 848/u);
        assert.match(text, /API errors 3/u);
        assert.match(text, /Human starts 37/u);
        assert.match(text, /Tool-result continuations 910/u);
        assert.match(text, /Native total tokens 5,106/u);
        assert.match(text, /Cache-read input tokens 0 851 of 851 recorded requests/u);
        assert.match(text, /Transcript runtime versions 2\.1\.353, 2\.1\.358/u);
        // The Claude desktop app reports no build of its own; the transcript's
        // runtime version is the engine's.
        assert.match(text, /App version Not reported/u);
        assert.match(text, /not completed human turns/u);
        assert.doesNotMatch(
            text,
            /CLI version|Native session transcript, host model usage and turn completion are unavailable|Router and turns|Turns seen in the browser/u
        );
        assert.doesNotMatch(text, /Estimated cost \$0/u);
    }
});

test("native usage distinguishes partial, actual zero and unavailable token fields, including lifecycle-only absence", () => {
    const transcript = nativeTranscriptFixture();
    const requests = transcript.requests;
    assert.ok(requests);
    const partial: NativeTranscriptEvidence = {
        ...transcript,
        status: "partial",
        requests: {
            ...requests,
            coverage: "partial",
            usage: {
                ...requests.usage,
                coverage: "partial",
                completeRequests: 0,
                input: { observedRequests: 1, tokens: 0 },
                cacheReadInput: { observedRequests: 0, tokens: null },
                totalTokens: null
            }
        }
    };
    const text = nativeViewText(render("overview", undefined, nativeTranscriptReport(partial)));
    assert.match(text, /Partial transcript snapshot/u);
    assert.match(text, /Provider requests ≥ 851/u);
    assert.match(text, /Native total tokens – Unknown/u);
    assert.match(text, /Reported input tokens ≥ 0 1 of 851 recorded requests/u);
    assert.match(text, /Cache-read input tokens – Unknown 0 of 851 recorded requests/u);
    const unavailable: NativeTranscriptEvidence = {
        source: "claude_project_transcript",
        status: "unavailable",
        firstRecordedAt: null,
        lastRecordedAt: null,
        requests: null,
        userEvents: null,
        host: null,
        turns: null
    };
    const noEvidence = nativeViewText(render("overview", undefined, nativeTranscriptReport(unavailable)));
    assert.match(noEvidence, /Native transcript evidence is unavailable/u);
    assert.doesNotMatch(noEvidence, /Provider requests 0|Native total tokens 0|Transcript runtime versions/u);
});

test("native root transcript is never presented as a selected thread or delegated task's usage", () => {
    const report = nativeTranscriptReport(nativeTranscriptFixture());
    const taskReport = {
        ...report,
        scope: {
            kind: "task",
            id: "fixture-task",
            parentSessionId: "fixture-root",
            workerSession: CLAUDE_NATIVE_ID,
            startedAt: "2026-12-27T03:00:00.000Z",
            endedAt: "2026-12-27T03:01:00.000Z",
            sharedWorker: false
        }
    };
    for (const markup of [render("overview", CLAUDE_NATIVE_ID, report), render("overview", undefined, taskReport)]) {
        const text = nativeViewText(markup);
        assert.doesNotMatch(text, /Native Claude Desktop usage|Provider requests 851|Transcript runtime versions|App version/u);
    }
});

test("native Claude usage renders accessible per-turn segments with distinct observed, observed-zero, partial and unavailable states", () => {
    const withTurns: NativeTranscriptEvidence = {
        source: "claude_project_transcript",
        status: "observed",
        firstRecordedAt: "2026-12-27T03:00:00.000Z",
        lastRecordedAt: "2026-12-27T03:03:00.000Z",
        requests: {
            coverage: "observed",
            assistantRows: 7,
            requests: 7,
            successfulRequests: 6,
            apiErrorRequests: 0,
            unknownOutcomeRequests: 1,
            repeatedRequestRows: 0,
            conflictingPairs: 0,
            unidentifiedRows: 0,
            usage: {
                coverage: "partial",
                completeRequests: 4,
                input: { observedRequests: 5, tokens: 16 },
                cacheReadInput: { observedRequests: 4, tokens: 20 },
                cacheCreationInput: { observedRequests: 4, tokens: 5 },
                output: { observedRequests: 5, tokens: 23 },
                totalTokens: null
            }
        },
        userEvents: {
            coverage: "observed",
            userRows: 4,
            events: 4,
            repeatedUserRows: 0,
            conflictingRows: 0,
            unidentifiedRows: 0,
            toolResultContinuations: 0,
            humanStarts: 1,
            hostSyntheticStarts: 1,
            taskNotificationStarts: 1,
            peerStarts: 1,
            unknownStarts: 0
        },
        host: {
            entrypoint: "claude-desktop",
            clientPlatform: "desktop_app",
            transcriptVersions: ["2.1.358"],
            desktopAppVersion: null
        },
        turns: {
            coverage: "partial",
            totalStarts: 4,
            truncated: false,
            unattributedRequests: 1,
            segments: [
                {
                    index: 0,
                    origin: "human",
                    boundary: "ended_by_next_start",
                    startedAt: "2026-12-27T03:00:00.000Z",
                    firstRequestAt: "2026-12-27T03:00:05.000Z",
                    lastRequestAt: "2026-12-27T03:00:12.000Z",
                    provider: null,
                    models: ["claude-sonnet-4-6"],
                    requests: 2,
                    successfulRequests: 2,
                    apiErrorRequests: 0,
                    unknownOutcomeRequests: 0,
                    usage: {
                        coverage: "observed",
                        completeRequests: 2,
                        input: { observedRequests: 2, tokens: 12 },
                        cacheReadInput: { observedRequests: 2, tokens: 20 },
                        cacheCreationInput: { observedRequests: 2, tokens: 5 },
                        output: { observedRequests: 2, tokens: 23 },
                        totalTokens: 60
                    },
                    operations: {
                        coverage: "observed",
                        totalOperations: 2,
                        conflictingOperations: 0,
                        unidentifiedOperations: 0,
                        byCategory: {
                            file_read: 1,
                            file_write: 0,
                            shell: 0,
                            search: 0,
                            web: 0,
                            mcp: 1,
                            agent: 0,
                            planning: 0,
                            other: 0
                        }
                    }
                },
                {
                    index: 1,
                    origin: "host_synthetic",
                    boundary: "ended_by_next_start",
                    startedAt: "2026-12-27T03:01:00.000Z",
                    firstRequestAt: "2026-12-27T03:01:05.000Z",
                    lastRequestAt: "2026-12-27T03:01:05.000Z",
                    provider: "anthropic",
                    models: ["claude-opus-4-6"],
                    requests: 1,
                    successfulRequests: 1,
                    apiErrorRequests: 0,
                    unknownOutcomeRequests: 0,
                    usage: {
                        coverage: "observed",
                        completeRequests: 1,
                        input: { observedRequests: 1, tokens: 0 },
                        cacheReadInput: { observedRequests: 1, tokens: 0 },
                        cacheCreationInput: { observedRequests: 1, tokens: 0 },
                        output: { observedRequests: 1, tokens: 0 },
                        totalTokens: 0
                    },
                    operations: {
                        coverage: "partial",
                        totalOperations: 1,
                        conflictingOperations: 1,
                        unidentifiedOperations: 1,
                        byCategory: {
                            file_read: 0,
                            file_write: 1,
                            shell: 0,
                            search: 0,
                            web: 0,
                            mcp: 0,
                            agent: 0,
                            planning: 0,
                            other: 0
                        }
                    }
                },
                {
                    index: 2,
                    origin: "peer",
                    boundary: "ended_by_next_start",
                    startedAt: "2026-12-27T03:01:30.000Z",
                    firstRequestAt: "2026-12-27T03:01:35.000Z",
                    lastRequestAt: "2026-12-27T03:01:40.000Z",
                    provider: null,
                    models: ["claude-sonnet-4-6"],
                    requests: 2,
                    successfulRequests: 2,
                    apiErrorRequests: 0,
                    unknownOutcomeRequests: 0,
                    usage: {
                        coverage: "partial",
                        completeRequests: 0,
                        input: { observedRequests: 1, tokens: 4 },
                        cacheReadInput: { observedRequests: 0, tokens: null },
                        cacheCreationInput: { observedRequests: 0, tokens: null },
                        output: { observedRequests: 1, tokens: 0 },
                        totalTokens: null
                    },
                    operations: {
                        coverage: "observed",
                        totalOperations: 0,
                        conflictingOperations: 0,
                        unidentifiedOperations: 0,
                        byCategory: {
                            file_read: 0,
                            file_write: 0,
                            shell: 0,
                            search: 0,
                            web: 0,
                            mcp: 0,
                            agent: 0,
                            planning: 0,
                            other: 0
                        }
                    }
                },
                {
                    index: 3,
                    origin: "task_notification",
                    boundary: "open",
                    startedAt: null,
                    firstRequestAt: "2026-12-27T03:02:00.000Z",
                    lastRequestAt: "2026-12-27T03:02:00.000Z",
                    provider: null,
                    models: [],
                    requests: 1,
                    successfulRequests: 0,
                    apiErrorRequests: 0,
                    unknownOutcomeRequests: 1,
                    usage: {
                        coverage: "unavailable",
                        completeRequests: 0,
                        input: { observedRequests: 0, tokens: null },
                        cacheReadInput: { observedRequests: 0, tokens: null },
                        cacheCreationInput: { observedRequests: 0, tokens: null },
                        output: { observedRequests: 0, tokens: null },
                        totalTokens: null
                    },
                    operations: {
                        coverage: "observed",
                        totalOperations: 0,
                        conflictingOperations: 0,
                        unidentifiedOperations: 0,
                        byCategory: {
                            file_read: 0,
                            file_write: 0,
                            shell: 0,
                            search: 0,
                            web: 0,
                            mcp: 0,
                            agent: 0,
                            planning: 0,
                            other: 0
                        }
                    }
                }
            ]
        }
    };
    const report = nativeTranscriptReport(withTurns);
    const parsedReport: unknown = report;
    assert.ok(isSessionDiagnosticsReport(parsedReport));
    const cliText = renderSessionDiagnosticsReport(parsedReport);
    assert.match(
        cliText,
        /tokens input=12 \(2\/2 requests\) cache-read=20 \(2\/2 requests\) cache-creation=5 \(2\/2 requests\) output=23 \(2\/2 requests\)/u
    );
    assert.match(
        cliText,
        /tokens input=0 \(1\/1 requests\) cache-read=0 \(1\/1 requests\) cache-creation=0 \(1\/1 requests\) output=0 \(1\/1 requests\)/u
    );
    assert.match(
        cliText,
        /tokens input=≥ 4 \(1\/2 requests\) cache-read=- \(0\/2 requests\) cache-creation=- \(0\/2 requests\) output=≥ 0 \(1\/2 requests\)/u
    );
    assert.match(
        cliText,
        /tokens input=- \(0\/1 requests\) cache-read=- \(0\/1 requests\) cache-creation=- \(0\/1 requests\) output=- \(0\/1 requests\)/u
    );

    for (const tab of ["overview", "threads"]) {
        const markup = render(tab, undefined, report);
        assert.match(markup, /aria-labelledby="native-transcript-turns-heading"/u);
        assert.match(markup, /aria-label="Recorded per-turn segments"/u);
        const text = nativeViewText(markup);
        assert.match(text, /Recorded per-turn segments/u);
        assert.match(text, /Partial per-turn breakdown \(4 of 4 explicit starts, 1 unattributed requests\)/u);
        assert.match(text, /#1 human ended by next start/u);
        assert.match(text, /claude-sonnet-4-6/u);
        assert.match(
            text,
            /60 observed: 2\/2 complete Input: 12 \(2\/2\) · Cache-read: 20 \(2\/2\) · Cache-creation: 5 \(2\/2\) · Output: 23 \(2\/2\)/u
        );
        assert.match(text, /file read: 1, mcp: 1/u);
        assert.match(text, /#2 host synthetic ended by next start/u);
        assert.match(text, /anthropic claude-opus-4-6/u);
        assert.match(text, /0 observed: 1\/1 complete Input: 0 \(1\/1\) · Cache-read: 0 \(1\/1\) · Cache-creation: 0 \(1\/1\) · Output: 0 \(1\/1\)/u);
        assert.match(text, /≥ 1 file write: 1, conflicts: 1, unidentified: 1/u);
        assert.match(text, /#3 peer ended by next start/u);
        assert.match(
            text,
            /Partial \(Unknown\) partial: 0\/2 complete Input: ≥ 4 \(1\/2\) · Cache-read: Unknown \(0\/2\) · Cache-creation: Unknown \(0\/2\) · Output: ≥ 0 \(1\/2\)/u
        );
        assert.match(text, /#4 task notification open/u);
        assert.match(
            text,
            /Unknown unavailable: 0\/1 complete Input: Unknown \(0\/1\) · Cache-read: Unknown \(0\/1\) · Cache-creation: Unknown \(0\/1\) · Output: Unknown \(0\/1\) 0 observed/u
        );
        assert.match(text, /Per-turn segments reflect explicit user starts, redacted operation categories and recorded token coverage/u);
        assert.doesNotMatch(text, /Human turn completion, per-turn usage and provider billing are not measured here/u);
    }
    const scopedMarkup = render("overview", CLAUDE_NATIVE_ID, report);
    assert.doesNotMatch(nativeViewText(scopedMarkup), /Recorded per-turn segments/u);
});

test("Codex rollout thread detail renders host-neutral per-turn evidence separately from Router telemetry", () => {
    const base = sessionDiagnosticsReport();
    const threads = base.threads as Record<string, unknown>[];
    const firstThread = threads[0];
    assert.ok(firstThread);
    const report = {
        ...base,
        threads: [
            {
                ...firstThread,
                turnEvidence: {
                    coverage: "observed",
                    totalStarts: 1,
                    truncated: false,
                    unattributedRequests: 0,
                    segments: [
                        {
                            index: 0,
                            origin: "human",
                            boundary: "open",
                            startedAt: "2026-09-18T21:18:00.000Z",
                            firstRequestAt: "2026-09-18T21:18:05.000Z",
                            lastRequestAt: "2026-09-18T21:18:05.000Z",
                            provider: "openai",
                            models: ["gpt-5.4"],
                            requests: 1,
                            successfulRequests: 1,
                            apiErrorRequests: 0,
                            unknownOutcomeRequests: 0,
                            usage: {
                                coverage: "observed",
                                completeRequests: 1,
                                input: { observedRequests: 1, tokens: 200 },
                                cacheReadInput: { observedRequests: 1, tokens: 300 },
                                cacheCreationInput: { observedRequests: 1, tokens: 0 },
                                output: { observedRequests: 1, tokens: 100 },
                                totalTokens: 600
                            },
                            operations: {
                                coverage: "observed",
                                totalOperations: 1,
                                conflictingOperations: 0,
                                unidentifiedOperations: 0,
                                byCategory: {
                                    file_read: 1,
                                    file_write: 0,
                                    shell: 0,
                                    search: 0,
                                    web: 0,
                                    mcp: 0,
                                    agent: 0,
                                    planning: 0,
                                    other: 0
                                }
                            }
                        }
                    ]
                }
            },
            ...threads.slice(1)
        ]
    };
    const markup = render("threads", undefined, report);
    const text = nativeViewText(markup);
    assert.match(text, /Codex rollout per-turn evidence/u);
    assert.match(text, /Recorded per-turn segments/u);
    assert.match(
        text,
        /600 observed: 1\/1 complete Input: 200 \(1\/1\) · Cache-read: 300 \(1\/1\) · Cache-creation: 0 \(1\/1\) · Output: 100 \(1\/1\)/u
    );
    assert.match(text, /Source: recorded Codex rollout for this thread/u);
});

function sessionReportWithToolCount(count: number): Record<string, unknown> {
    const report = sessionDiagnosticsReport();
    const aggregates = report.aggregates as Record<string, unknown>;
    const toolCallsByName = Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`tool-${String(index + 1).padStart(2, "0")}`, index + 1])
    );
    const toolCallsTotal = Object.values(toolCallsByName).reduce((total, calls) => total + calls, 0);
    return {
        ...report,
        aggregates: {
            ...aggregates,
            toolCallsCoverage: "observed",
            toolCallsTotal,
            toolCallsByName
        }
    };
}

test("top tool chart reports its retained count and expands beyond the compact preview", () => {
    for (const count of [0, 10, 11]) {
        const markup = render("overview", undefined, sessionReportWithToolCount(count));

        if (count === 0) {
            assert.match(markup, /No tool calls were recorded in this session/u);
            assert.doesNotMatch(markup, /data-retained-tool-expansion/u);
            assert.doesNotMatch(markup, /data-retained-tool-count/u);
            continue;
        }

        assert.match(markup, new RegExp(`data-retained-tool-count="${count}"`, "u"));
        assert.match(
            markup,
            new RegExp(
                String.raw`Showing ${Math.min(count, 10)} of ${count} retained tool names; the report does not state whether additional names were omitted upstream\.`,
                "u"
            )
        );
        if (count > 10) {
            assert.match(markup, /data-retained-tool-expansion="true"/u);
            assert.match(markup, /Show all 11 retained tool names/u);
            assert.match(markup, /aria-label="All retained tool calls by name"/u);
        } else {
            assert.doesNotMatch(markup, /data-retained-tool-expansion/u);
            assert.match(markup, /Showing 10 of 10 retained tool names/u);
        }
    }
});

test("UsageFleetDiagnosticsView scopes observed and partial native usage separately from rollout tokens", () => {
    const scan = fleetScanResponse();
    assert.ok(isSessionFleetScanResponse(scan));
    const observedNativeRow = {
        ...scan.sessions[0]!,
        id: "native:claude_code:11111111-2222-4333-8444-555555555555",
        clientSurface: "claude_code" as const,
        rolloutCoverage: "not_covered" as const,
        threads: null,
        totalTokens: null,
        inputTokens: null,
        cachedInputTokens: null,
        cacheHitPct: null,
        cacheDrops: null,
        compactions: null,
        maxSkillsLoaded: null,
        toolFailures: null,
        preToolUseBlocks: null,
        topFailureCategory: null,
        routerRequests: null,
        routerFailures: null,
        routerSkipped: null,
        providers: null,
        delegation: {
            coverage: "not_covered" as const,
            delegationCalls: null,
            delegationCallsByTool: {},
            taskWatchCalls: null,
            orchestratorMcpCalls: null,
            inlineMcpCalls: null,
            tasks: []
        },
        nativeUsage: {
            coverage: "observed" as const,
            sources: ["claude_project_transcript" as const],
            turnsObserved: 1,
            requests: 1,
            usage: {
                coverage: "observed" as const,
                completeRequests: 1,
                input: { observedRequests: 1, tokens: 10 },
                cacheReadInput: { observedRequests: 1, tokens: 20 },
                cacheCreationInput: { observedRequests: 1, tokens: 5 },
                output: { observedRequests: 1, tokens: 15 },
                totalTokens: 50
            }
        }
    };
    const partialNativeRow = {
        ...observedNativeRow,
        id: "native:claude_code:22222222-2222-4333-8444-555555555555",
        nativeUsage: {
            coverage: "partial" as const,
            sources: ["claude_project_transcript" as const],
            turnsObserved: 1,
            requests: 2,
            usage: {
                coverage: "partial" as const,
                completeRequests: 0,
                input: { observedRequests: 1, tokens: 7 },
                cacheReadInput: { observedRequests: 1, tokens: 0 },
                cacheCreationInput: { observedRequests: 0, tokens: null },
                output: { observedRequests: 1, tokens: 3 },
                totalTokens: null
            }
        }
    };
    const combinedScan = {
        ...scan,
        sessions: [scan.sessions[0]!, observedNativeRow, partialNativeRow],
        totals: {
            ...scan.totals,
            sessions: 3,
            nativeUsage: {
                coverage: "partial" as const,
                sessionsObserved: 1,
                sessionsPartial: 1,
                sources: ["claude_project_transcript" as const],
                turnsObserved: 2,
                requests: 3,
                usage: {
                    coverage: "partial" as const,
                    completeRequests: 1,
                    input: { observedRequests: 2, tokens: 17 },
                    cacheReadInput: { observedRequests: 2, tokens: 20 },
                    cacheCreationInput: { observedRequests: 1, tokens: 5 },
                    output: { observedRequests: 2, tokens: 18 },
                    totalTokens: null
                }
            }
        }
    };
    assert.ok(isSessionFleetScanResponse(combinedScan));
    const markup = renderToStaticMarkup(
        UsageFleetDiagnosticsView({
            view: "sessions",
            range: "24H",
            scan: combinedScan,
            scanFailure: null,
            hooks: null,
            hooksFailure: null,
            hooksSinceDays: 7
        })
    );
    assert.match(markup, /Host tokens/u);
    assert.match(markup, /1 complete, 1 partial/u);
    assert.match(markup, /50 \(native\)/u);
    assert.match(markup, /Partial \(native\)/u);
});

test("SessionDiagnosticsView renders visibly scoped observed native usage aggregate when transcript block is absent", () => {
    const base = sessionDiagnosticsReport();
    const report: Record<string, unknown> = {
        ...base,
        requestedId: CLAUDE_NATIVE_ID,
        rootSessionId: CLAUDE_NATIVE_ID,
        scope: { kind: "session", id: CLAUDE_NATIVE_ID },
        clientSurface: "claude_code",
        threads: [],
        router: [],
        acpPins: [],
        delegatedTasks: [],
        peerRequests: [],
        linkedGoals: [],
        nativeSession: {
            startedAt: "2026-12-27T03:00:00.000Z",
            lastObservedAt: "2026-12-27T03:01:00.000Z",
            endedAt: null,
            model: "claude-opus-5-6",
            workspace: "AutoDev"
        },
        aggregates: {
            ...(base.aggregates as Record<string, unknown>),
            threadCount: 0,
            totalTokens: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            turnsTotal: 0,
            routerRequests: 0,
            toolCallsCoverage: "not_covered",
            toolCallsTotal: null,
            nativeUsage: {
                coverage: "observed",
                sources: ["claude_project_transcript"],
                turnsObserved: 1,
                requests: 1,
                usage: {
                    coverage: "observed",
                    completeRequests: 1,
                    input: { observedRequests: 1, tokens: 0 },
                    cacheReadInput: { observedRequests: 1, tokens: 0 },
                    cacheCreationInput: { observedRequests: 1, tokens: 0 },
                    output: { observedRequests: 1, tokens: 0 },
                    totalTokens: 0
                }
            }
        }
    };
    const parsedReport: unknown = report;
    assert.ok(isSessionDiagnosticsReport(parsedReport));
    const text = nativeViewText(render("overview", undefined, report));
    assert.match(text, /Host usage/u);
    assert.match(text, /Native total tokens 0/u);
    assert.match(text, /observed: 1 of 1 requests complete/u);
    // Scoped thread view does not borrow the root's native usage aggregate.
    const scopedText = nativeViewText(render("overview", CLAUDE_NATIVE_ID, report));
    assert.doesNotMatch(scopedText, /Host usage/u);
});
