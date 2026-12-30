import assert from "node:assert/strict";
import test from "node:test";

import {
    classifyToolFailure,
    fleetNativeUsageTotalsSchema,
    type FleetScanTotals,
    type HookDenialSummary,
    isSessionDiagnosticsReport,
    isSessionFleetScanResponse,
    isSessionHookDenialsResponse,
    isSessionRecentListResponse,
    isToolFailureCategory,
    type NativeInvocationEvidence,
    renderFleetScanReport,
    renderHookDenialsReport,
    renderRecentSessions,
    renderSessionDiagnosticsReport,
    safeRepositoryRelativePath,
    SESSION_DIAGNOSTICS_SCHEMA,
    SESSION_FLEET_SCAN_SCHEMA,
    SESSION_HOOK_DENIALS_SCHEMA,
    SESSION_RECENT_LIST_SCHEMA,
    type SessionDiagnosticsAggregates,
    type SessionDiagnosticsReport,
    sessionDiagnosticsReportSchema,
    type SessionFleetScanResponse,
    type SessionHookDenialsResponse,
    type SessionNativeUsageAggregate,
    sessionNativeUsageAggregateSchema,
    type SessionRecentListResponse,
    type SessionThreadEfficiency,
    summarizeFleetNativeUsageTotals,
    TOOL_FAILURE_CATEGORIES
} from "../src/diagnostics/index.ts";

const SESSION_ID = "01a0ba14-d54c-78f2-9367-3f80e9a8f75f";
const THREAD_ID = "01a0ba16-d54c-78f2-9367-3f80e9a8f75f";

function aggregates(): SessionDiagnosticsAggregates {
    return {
        threadCount: 1,
        totalTokens: 1000,
        inputTokens: 800,
        cachedInputTokens: 400,
        outputTokens: 100,
        reasoningOutputTokens: 50,
        cacheHitPct: 50,
        reasoningPct: 50,
        peakInputTokens: 800,
        cacheDrops: 0,
        compactions: 0,
        contextCompactedEvents: 0,
        maxReplacementItems: 0,
        maxReplacementBytes: 0,
        maxReplacementImages: 0,
        responseImageItems: 0,
        maxInitialDeveloperBytes: 0,
        maxInitialDeveloperChars: 0,
        maxInitialDeveloperTokens: null,
        maxSkillsCatalogBytes: 0,
        maxSkillsLoaded: 0,
        skillsByRoot: {},
        uniqueSkillsRead: 0,
        skillReadCounts: {},
        turnsTotal: 1,
        turnsByOutcome: { completed: 1 },
        gapsCount: 0,
        toolCallsCoverage: "observed",
        toolCallsTotal: 1,
        toolCallsByName: { read_file: 1 },
        toolFailuresTotal: 1,
        toolFailuresByCategory: { "pretooluse-hook": 1 },
        preToolUseBlocks: 1,
        routerRequests: 1,
        routerFailures: 0,
        routerSkippedTotal: 0,
        routerSkippedByReason: {},
        routerRetries: 0,
        exhaustionWaits: 0,
        transportErrors: 0,
        providerHops: 0,
        byProvider: {
            claude: { requests: 1, failures: 0, elapsedMs: 120, toolCalls: 1 }
        }
    };
}

function report(): SessionDiagnosticsReport {
    return {
        schema: SESSION_DIAGNOSTICS_SCHEMA,
        found: true,
        requestedId: SESSION_ID,
        rootSessionId: SESSION_ID,
        clientSurface: "codex_desktop",
        delegation: {
            coverage: "observed",
            delegationCalls: 1,
            delegationCallsByTool: { delegate_request: 1 },
            taskWatchCalls: 2,
            orchestratorMcpCalls: 4,
            inlineMcpCalls: 1,
            tasks: [
                {
                    id: "task-explorer-001",
                    kind: "task",
                    role: "explorer",
                    status: "completed",
                    terminal: true,
                    statusSource: "coordinator",
                    failureKind: null
                }
            ]
        },
        threads: [
            {
                id: THREAD_ID,
                sessionId: SESSION_ID,
                parentId: null,
                nickname: "worker",
                role: "worker",
                model: "autodev/worker",
                modelProvider: "claude",
                cliVersion: "1.2.3",
                clientSurface: "codex_desktop",
                cwd: "/repo",
                file: "/repo/.rollout.jsonl",
                start: "2026-11-10T12:00:00.000Z",
                end: "2026-11-10T12:00:10.000Z",
                counts: { turns: 1 },
                turns: [
                    {
                        turnId: "t1",
                        started: "2026-11-10T12:00:02.000Z",
                        ended: "2026-11-10T12:00:10.000Z",
                        outcome: "completed",
                        detail: "done"
                    }
                ],
                gaps: [],
                tools: { read_file: 1 },
                toolFailures: [
                    {
                        at: "2026-11-10T12:00:05.000Z",
                        tool: "read_file",
                        callId: "c1",
                        detail: "Command blocked by PreToolUse hook: no secrets",
                        category: "pretooluse-hook",
                        input: 'read_file {path:"README.md"}'
                    }
                ],
                investigation: {
                    observed: true,
                    firstEditAt: null,
                    toolCalls: 1,
                    tokens: 1000,
                    filesRead: 1,
                    repeatedReads: 0,
                    searches: 0,
                    repeatedSearches: 0,
                    context: { ccc: 0, graph: 0, lsp: 0 }
                }
            }
        ],
        router: [
            {
                thread: THREAD_ID,
                model: "autodev/worker",
                matchedBy: "thread",
                requests: 1,
                byProvider: {
                    claude: { requests: 1, failures: 0, elapsedMs: 120, toolCalls: 1 }
                },
                failures: [],
                providerSequence: ["claude"],
                modelSequence: ["claude-sonnet-5"]
            }
        ],
        logs: [
            {
                file: "/repo/run/codex-model-router.launchd.err.log",
                modified: "2026-11-10T12:00:10.000Z",
                bytes: 128
            }
        ],
        live: null,
        efficiency: null,
        aggregates: aggregates(),
        eventsPage: { items: [], total: 0, limit: 50, offset: 0, hasMore: false },
        itemsPage: { items: [], total: 0, limit: 50, offset: 0, hasMore: false }
    };
}

function threadEfficiency(): SessionThreadEfficiency {
    return {
        tokens: {
            observed: true,
            samples: 1,
            inputTokens: 800,
            cachedInputTokens: 400,
            outputTokens: 100,
            reasoningOutputTokens: 50,
            totalTokens: 1000,
            cacheHitPct: 50,
            reasoningPct: 50,
            peakInputTokens: 800,
            cacheDrops: 0
        },
        compaction: {
            count: 0,
            contextCompactedEvents: 0,
            maxReplacementItems: 0,
            maxReplacementBytes: 0,
            maxReplacementImages: 0,
            responseImageItems: 0
        },
        prompt: {
            initialDeveloperBytes: 2048,
            initialDeveloperChars: 2000,
            initialDeveloperTokens: null,
            skillsCatalogBytes: 512,
            skillsLoaded: 2,
            skillsByRoot: { r2: 2 },
            skillsRead: ["bug-fix", "kiss"],
            skillReadCounts: { "bug-fix": 3, kiss: 1 }
        }
    };
}

/**
A report whose one thread carries efficiency evidence.
*/
function measuredReport(
    options: {
        readonly prompt?: Partial<SessionThreadEfficiency["prompt"]>;
        readonly aggregateOverrides?: Partial<SessionDiagnosticsAggregates>;
    } = {}
): SessionDiagnosticsReport {
    const base = report();
    const efficiency = threadEfficiency();
    const prompt = options.prompt ?? {};
    const aggregateOverrides = options.aggregateOverrides ?? {};
    return {
        ...base,
        threads: [
            {
                ...base.threads[0]!,
                efficiency: {
                    ...efficiency,
                    prompt: { ...efficiency.prompt, ...prompt }
                }
            }
        ],
        aggregates: {
            ...aggregates(),
            maxInitialDeveloperBytes: 2048,
            maxInitialDeveloperChars: 2000,
            maxSkillsCatalogBytes: 512,
            maxSkillsLoaded: 2,
            skillsByRoot: { r2: 2 },
            uniqueSkillsRead: 2,
            skillReadCounts: { "bug-fix": 3, kiss: 1 },
            ...aggregateOverrides
        }
    };
}

/**
A measured report whose prompt lacks its character count.
*/
function withoutPromptChars(): unknown {
    const base = measuredReport();
    const thread = base.threads[0]!;
    const efficiency = thread.efficiency!;
    const { initialDeveloperChars: _omitted, ...prompt } = efficiency.prompt;
    return {
        ...base,
        threads: [{ ...thread, efficiency: { ...efficiency, prompt } }]
    };
}

function recentList(): SessionRecentListResponse {
    return {
        schema: SESSION_RECENT_LIST_SCHEMA,
        limit: 10,
        sessions: [
            {
                id: SESSION_ID,
                started: "2026-11-10T12:00:00.000Z",
                lastWrite: "2026-11-10T12:00:10.000Z",
                threads: 2,
                cwd: "/repo",
                clientSurface: "codex_desktop"
            }
        ]
    };
}

function fleetTotals(): FleetScanTotals {
    return {
        sessions: 1,
        rolloutSessionsObserved: 1,
        tokenSessionsObserved: 1,
        routerSessionsObserved: 1,
        threads: 2,
        totalTokens: 1000,
        inputTokens: 800,
        cachedInputTokens: 400,
        cacheHitPct: 50,
        cacheDrops: 0,
        compactions: 0,
        toolFailuresByCategory: { "pretooluse-hook": 1 },
        preToolUseReasons: [{ reason: "no secrets", count: 1 }],
        routerSkippedByReason: [{ key: "probe_unavailable", count: 2 }],
        delegation: {
            sessionsObserved: 1,
            sessionsDelegating: 1,
            delegationCalls: 1,
            taskWatchCalls: 2,
            orchestratorMcpCalls: 4,
            inlineMcpCalls: 1,
            delegatedTasks: 1,
            tasksByStatus: { completed: 1 },
            failedTasksByKind: {}
        }
    };
}

function fleetScan(): SessionFleetScanResponse {
    return {
        schema: SESSION_FLEET_SCAN_SCHEMA,
        limit: 10,
        sessions: [
            {
                id: SESSION_ID,
                started: "2026-11-10T12:00:00.000Z",
                lastWrite: "2026-11-10T12:00:10.000Z",
                cwd: "/repo",
                clientSurface: "codex_desktop",
                rolloutCoverage: "observed",
                threads: 2,
                totalTokens: 1000,
                inputTokens: 800,
                cachedInputTokens: 400,
                cacheHitPct: 50,
                cacheDrops: 0,
                compactions: 0,
                maxSkillsLoaded: 0,
                toolFailures: 1,
                preToolUseBlocks: 1,
                topFailureCategory: "pretooluse-hook",
                routerRequests: 1,
                routerFailures: 0,
                routerSkipped: { probe_unavailable: 2 },
                providers: { claude: 1 },
                delegation: {
                    coverage: "observed",
                    delegationCalls: 1,
                    delegationCallsByTool: { delegate_request: 1 },
                    taskWatchCalls: 2,
                    orchestratorMcpCalls: 4,
                    inlineMcpCalls: 1,
                    tasks: [
                        {
                            id: "task-explorer-001",
                            kind: "task",
                            role: "explorer",
                            status: "completed",
                            terminal: true,
                            statusSource: "coordinator",
                            failureKind: null
                        }
                    ]
                }
            }
        ],
        totals: fleetTotals()
    };
}

function hookSummary(): HookDenialSummary {
    return {
        logFile: "/repo/hooks/hooks.log",
        sinceDays: 7,
        cutoff: "2026-11-03T00:00:00.000Z",
        totalLines: 12,
        preToolUseDenials: 2,
        byPolicy: { "no-secrets": 2 },
        byRole: { worker: 2 },
        byReason: [{ reason: "no secrets", count: 2 }],
        topCommands: [{ commandHead: "cat .env", policy: "no-secrets", count: 2 }],
        coverage: {
            status: "complete",
            fileBytes: 512,
            startOffset: 0,
            endOffset: 512,
            scannedBytes: 512,
            oversizedLines: 0,
            reasons: []
        }
    };
}

function hookDenials(): SessionHookDenialsResponse {
    return { schema: SESSION_HOOK_DENIALS_SCHEMA, summary: hookSummary() };
}

test("a repository path that carries a control character is not stored as evidence", () => {
    assert.equal(safeRepositoryRelativePath("docs/guide.md"), "docs/guide.md");
    for (const code of [0, 0x09, 0x0a, 0x1f, 0x7f]) {
        assert.equal(safeRepositoryRelativePath(`docs/a${String.fromCharCode(code)}b.md`), null);
    }
});

test("tool failures are categorized by the first rule that matches", () => {
    assert.equal(classifyToolFailure("Command blocked by PreToolUse hook: denied"), "pretooluse-hook");
    assert.equal(classifyToolFailure("Delegation is unavailable in this session"), "delegation-unavailable");
    assert.equal(classifyToolFailure("collab spawn failed: agent thread limit reached"), "spawn-limit");
    assert.equal(classifyToolFailure("apply_patch verification failed"), "apply-patch");
    assert.equal(classifyToolFailure("Transport closed"), "transport-closed");
    assert.equal(classifyToolFailure("aborted by user"), "aborted");
    assert.equal(classifyToolFailure("something else entirely"), "other");
});

test("a JSON-wrapped syntax error is its own category, not a plain syntax error", () => {
    const detail = "SyntaxError: Unexpected token ':'";
    assert.equal(classifyToolFailure(detail), "syntax-error");
    assert.equal(classifyToolFailure(detail, '{"path":"README.md"}'), "json-wrap-syntax");
});

test("every category name is a known category", () => {
    assert.ok(TOOL_FAILURE_CATEGORIES.includes("pretooluse-hook"));
    assert.ok(TOOL_FAILURE_CATEGORIES.includes("json-wrap-syntax"));
    assert.equal(isToolFailureCategory("pretooluse-hook"), true);
    assert.equal(isToolFailureCategory("not-a-category"), false);
    assert.equal(isToolFailureCategory(""), false);
});

test("the diagnostics report validator accepts a report and rejects a broken one", () => {
    assert.equal(isSessionDiagnosticsReport(report()), true);
    assert.equal(isSessionDiagnosticsReport(null), false);
    assert.equal(isSessionDiagnosticsReport("not an object"), false);

    // A report on a superseded contract is not this contract's report.
    const wrongSchema = { ...report(), schema: "autodev-session-diagnostics-v2" };
    assert.equal(isSessionDiagnosticsReport(wrongSchema), false);

    const brokenAggregate = {
        ...report(),
        aggregates: { ...aggregates(), totalTokens: "many" }
    };
    assert.equal(isSessionDiagnosticsReport(brokenAggregate), false);

    const brokenThread = {
        ...report(),
        threads: [{ ...report().threads[0], investigation: { observed: "yes" } }]
    };
    assert.equal(isSessionDiagnosticsReport(brokenThread), false);

    const brokenInvestigation = {
        ...report(),
        threads: [
            {
                ...report().threads[0],
                investigation: { ...report().threads[0]!.investigation, tokens: null }
            }
        ]
    };
    assert.equal(isSessionDiagnosticsReport(brokenInvestigation), true, "an unobserved token count is null, not a missing measurement");
});

test("the diagnostics report carries no bridge-log alert field", () => {
    // The bridge log tails are machine-wide, so a report that carried their
    // failures made every session's page claim the machine's problems. The
    // contract no longer has the field, and a payload that still carries it
    // is parsed without it rather than accepted as session evidence.
    const parsed = sessionDiagnosticsReportSchema.parse({
        ...report(),
        bridgeAlerts: [{ file: "/repo/hooks/claude-bridge.launchd.log", count: 3, samples: ["spawn rejected"] }]
    });
    assert.equal("bridgeAlerts" in parsed, false);
    assert.equal(isSessionDiagnosticsReport(report()), true);
});

test("the prompt measurements validate characters, tokens and skill read counts", () => {
    assert.equal(isSessionDiagnosticsReport(measuredReport()), true);
    assert.equal(
        isSessionDiagnosticsReport(
            measuredReport({ prompt: { initialDeveloperTokens: 512 }, aggregateOverrides: { maxInitialDeveloperTokens: 512 } })
        ),
        true,
        "a token count is accepted when a tokenizer measured it"
    );

    const rejected: Record<string, SessionDiagnosticsReport | unknown> = {
        "missing chars": withoutPromptChars(),
        "negative tokens": measuredReport({ prompt: { initialDeveloperTokens: -1 } }),
        "fractional chars": measuredReport({ prompt: { initialDeveloperChars: 1.5 } }),
        "string tokens": measuredReport({
            prompt: { initialDeveloperTokens: "512" as unknown as number }
        }),
        "count for an unread skill": measuredReport({
            prompt: { skillReadCounts: { "bug-fix": 3, kiss: 1, dry: 1 } }
        }),
        "read skill without a count": measuredReport({
            prompt: { skillReadCounts: { "bug-fix": 3 } }
        }),
        "zero count": measuredReport({
            prompt: { skillReadCounts: { "bug-fix": 0, kiss: 1 } }
        }),
        "fractional count": measuredReport({
            prompt: { skillReadCounts: { "bug-fix": 1.5, kiss: 1 } }
        }),
        "duplicate skill": measuredReport({
            prompt: { skillsRead: ["kiss", "kiss"], skillReadCounts: { kiss: 2 } }
        }),
        "aggregate unique mismatch": measuredReport({ aggregateOverrides: { uniqueSkillsRead: 3 } }),
        "aggregate missing counts": {
            ...measuredReport(),
            aggregates: { ...measuredReport().aggregates, skillReadCounts: undefined }
        },
        "aggregate string tokens": measuredReport({ aggregateOverrides: { maxInitialDeveloperTokens: "1" as unknown as number } })
    };
    for (const [name, payload] of Object.entries(rejected)) assert.equal(isSessionDiagnosticsReport(payload), false, name);
});

test("the efficiency text shows prompt characters, unknown tokens and repeated skill reads", () => {
    const text = renderSessionDiagnosticsReport(measuredReport(), {
        failures: false,
        efficiency: true,
        items: false,
        events: false
    });
    assert.match(text, /prompt dev=2\.0 KB\/2000 chars\/\? tokens /u);
    assert.match(text, /read=2 \[bug-fix×3, kiss\]/u);

    const tokenized = renderSessionDiagnosticsReport(
        measuredReport({ prompt: { initialDeveloperTokens: 512 }, aggregateOverrides: { maxInitialDeveloperTokens: 512 } }),
        {
            failures: false,
            efficiency: true,
            items: false,
            events: false
        }
    );
    assert.match(tokenized, /\/2000 chars\/512 tokens /u);
});

test("the other diagnostics validators fail closed on a malformed payload", () => {
    assert.equal(isSessionRecentListResponse(recentList()), true);
    assert.equal(isSessionRecentListResponse({ ...recentList(), limit: "10" }), false);
    assert.equal(isSessionRecentListResponse({ ...recentList(), sessions: {} }), false);

    assert.equal(isSessionFleetScanResponse(fleetScan()), true);
    assert.equal(
        isSessionFleetScanResponse({
            ...fleetScan(),
            totals: { ...fleetTotals(), cacheHitPct: "50" }
        }),
        false
    );

    assert.equal(isSessionHookDenialsResponse(hookDenials()), true);
    assert.equal(
        isSessionHookDenialsResponse({
            ...hookDenials(),
            summary: { ...hookSummary(), preToolUseDenials: "two" }
        }),
        false
    );
});

test("the text report names the session, its threads and its failures", () => {
    const text = renderSessionDiagnosticsReport(report(), {
        failures: true,
        efficiency: false,
        items: false,
        events: false
    });
    assert.match(text, /thread 01a0ba16-d54c-78f2-9367-3f80e9a8f75f/u);
    assert.match(text, /role=worker/u);
    assert.match(text, /TOOL FAILED/u);
    assert.match(text, /PreToolUse hook/u);
    assert.match(text, /autodev\/worker/u);
});

test("a report that matched no rollout or native observation says so instead of rendering nothing", () => {
    const text = renderSessionDiagnosticsReport({
        ...report(),
        found: false,
        threads: [],
        router: []
    });
    // `found: false` means neither evidence source matched, so the text names
    // both rather than implying only rollouts were searched.
    assert.match(text, /No rollout or retained native lifecycle observation found/u);
});

test("session diagnostics validate and render Antigravity invocation evidence without implying human turns", () => {
    const invocationEvidence: NativeInvocationEvidence = {
        source: "antigravity_ide_hooks",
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
                startedAt: "2026-12-10T12:00:00.000Z",
                endedAt: "2026-12-10T12:00:01.000Z",
                model: "gemini-3-pro"
            }
        ]
    };
    const antigravityReport: SessionDiagnosticsReport = {
        ...report(),
        clientSurface: "antigravity_ide",
        nativeSession: {
            startedAt: null,
            lastObservedAt: "2026-12-10T12:00:01.000Z",
            endedAt: null,
            model: "gemini-3-pro",
            workspace: null,
            invocationEvidence
        }
    };

    assert.equal(sessionDiagnosticsReportSchema.safeParse(antigravityReport).success, true);
    const text = renderSessionDiagnosticsReport(antigravityReport);
    assert.match(text, /Antigravity model invocations coverage=observed starts=1 shown=1/u);
    assert.match(text, /session tool operations coverage=observed starts=1 unidentified=0 categories=shell=1/u);
    assert.match(text, /boundary=ended_by_post_invocation/u);
    assert.match(text, /model=gemini-3-pro/u);
    assert.match(text, /not human turns/u);
    assert.match(text, /do not report token usage/u);

    const withPrivateToolMetadata = {
        ...antigravityReport,
        nativeSession: {
            ...antigravityReport.nativeSession,
            invocationEvidence: {
                ...invocationEvidence,
                segments: invocationEvidence.segments.map((segment) => ({ ...segment, toolName: "private-tool-name" }))
            }
        }
    };
    assert.equal(isSessionDiagnosticsReport(withPrivateToolMetadata), false);
});

test("native turn text labels an unobserved duration with a dash", () => {
    const text = renderSessionDiagnosticsReport({
        ...report(),
        nativeSession: {
            startedAt: null,
            lastObservedAt: "2026-12-10T12:00:00.000Z",
            endedAt: null,
            model: null,
            workspace: null,
            observedTurns: [
                {
                    turnKey: "native-turn-without-duration",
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
    assert.match(text, /turn=native-turn-without-duration outcome=completed duration=- inter-turn=- goal=-/u);
});

test("linked goal text renders nested budget values without inventing missing observations", () => {
    const text = renderSessionDiagnosticsReport({
        ...report(),
        linkedGoalsStatus: "partial",
        linkedGoals: [
            {
                goalId: "01900000-0000-7000-8000-000000000001",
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
    assert.match(text, /progress=- continuations=- workspace=-/u);
    assert.match(text, /continuation liveness not observed/u);
    assert.doesNotMatch(text, /null%|continuations=null/u);
});

test("the recent-sessions text lists the session and its thread count", () => {
    const text = renderRecentSessions(recentList());
    assert.match(text, /01a0ba14-d54c-78f2-9367-3f80e9a8f75f/u);
    assert.match(text, /threads=2/u);
    assert.match(text, /client=codex_desktop/u);
});

test("the fleet scan text carries the totals and the per-session row", () => {
    const text = renderFleetScanReport(fleetScan());
    assert.match(text, /fleet scan \(1 sessions, 2 threads\)/u);
    assert.match(text, /client=codex_desktop/u);
    assert.match(text, /tokens=/u);
    assert.match(text, /pretooluse-hook/u);
});

test("fleet diagnostics expose one covered/uncovered cohort without fabricated metrics", () => {
    const observed = fleetScan();
    const uncovered = {
        ...observed.sessions[0]!,
        id: "native:claude_code:recent",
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
        // Native child pins can carry real Router evidence without a root rollout.
        routerRequests: 1,
        routerFailures: 0,
        routerSkipped: {},
        providers: { claude: 1 },
        delegation: {
            ...observed.sessions[0]!.delegation,
            coverage: "not_covered" as const,
            delegationCalls: null,
            delegationCallsByTool: {},
            taskWatchCalls: null,
            orchestratorMcpCalls: null,
            inlineMcpCalls: null
        }
    };
    const fleet = {
        ...observed,
        sessions: [uncovered, ...observed.sessions],
        totals: { ...observed.totals, sessions: 2, routerSessionsObserved: 2 }
    };
    assert.ok(isSessionFleetScanResponse(fleet));
    const text = renderFleetScanReport(fleet);
    assert.match(text, /coverage: rollouts=1\/2 tokens=1\/2 router=2\/2/u);
    assert.match(text, /native:claude_code:recent.*rollout=not_covered th=- tok=-/u);
    assert.match(text, /fail=- hooks=- skip=0 req=1 providers=claude:1/u);
    assert.equal(isSessionFleetScanResponse({ ...fleet, sessions: [{ ...uncovered, toolFailures: 0 }, ...observed.sessions] }), false);
    assert.equal(isSessionFleetScanResponse({ ...fleet, totals: { ...fleet.totals, rolloutSessionsObserved: 2 } }), false);
    assert.equal(isSessionFleetScanResponse({ ...fleet, sessions: [uncovered, uncovered] }), false);
    assert.equal(isSessionFleetScanResponse({ ...fleet, limit: 1 }), false);
});

test("diagnostics guards reject unrecognised clientSurface values and accept null", () => {
    assert.equal(isSessionDiagnosticsReport({ ...report(), clientSurface: null }), true);
    assert.equal(isSessionDiagnosticsReport({ ...report(), clientSurface: "bogus" }), false);
    assert.equal(
        isSessionDiagnosticsReport({
            ...report(),
            threads: [{ ...report().threads[0]!, clientSurface: "bogus" }]
        }),
        false
    );
    assert.equal(
        isSessionRecentListResponse({
            ...recentList(),
            sessions: [{ ...recentList().sessions[0]!, clientSurface: "bogus" }]
        }),
        false
    );
    assert.equal(
        isSessionFleetScanResponse({
            ...fleetScan(),
            sessions: [{ ...fleetScan().sessions[0]!, clientSurface: "bogus" }]
        }),
        false
    );
});

test("thread text rendering carries clientSurface or dash when unobserved", () => {
    const observed = renderSessionDiagnosticsReport(report());
    assert.match(observed, /codex=1\.2\.3 client=codex_desktop/u);
    const unobserved = renderSessionDiagnosticsReport({
        ...report(),
        clientSurface: null,
        threads: [{ ...report().threads[0]!, clientSurface: null }]
    });
    assert.match(unobserved, /codex=1\.2\.3 client=-/u);
});

test("session text identifies the originating client's version with its source", () => {
    const render = (surface: SessionDiagnosticsReport["clientSurface"], clientVersion?: SessionDiagnosticsReport["clientVersion"]): string =>
        renderSessionDiagnosticsReport({
            ...report(),
            clientSurface: surface,
            ...(clientVersion && { clientVersion })
        });
    const app = render("codex_desktop", { version: "26.1212.42035", source: "http_user_agent" });
    assert.match(app, /App version 26\.1212\.42035 \(client request User-Agent\) client=codex_desktop/u);
    assert.match(render("codex_desktop"), /App version Not observed client=codex_desktop/u);
    assert.match(
        render("codex_cli", { version: "0.171.0", source: "codex_session_meta" }),
        /CLI version 0\.171\.0 \(Codex session metadata\) client=codex_cli/u
    );
    assert.match(render("claude_code"), /Client version Not reported client=claude_code/u);
    assert.match(render("chatgpt"), /Client version Not applicable client=chatgpt/u);
});

test("the hook denial text separates an empty window from a populated one", () => {
    const empty = renderHookDenialsReport({
        ...hookSummary(),
        preToolUseDenials: 0
    });
    assert.match(empty, /no structured PreToolUse denial entries/u);

    const populated = renderHookDenialsReport(hookSummary());
    assert.match(populated, /preToolUseDenials=2 coverage=complete/u);
    assert.match(populated, /cat \.env/u);

    const partial = renderHookDenialsReport({
        ...hookSummary(),
        coverage: {
            status: "partial",
            fileBytes: 1024,
            startOffset: 512,
            endOffset: 1024,
            scannedBytes: 512,
            oversizedLines: 1,
            reasons: ["byte_budget", "oversized_line"]
        }
    });
    assert.match(partial, /coverage=partial \(byte_budget,oversized_line; scanned 512\/1024 bytes\)/u);

    const missing = renderHookDenialsReport({
        ...hookSummary(),
        totalLines: 0,
        preToolUseDenials: 0,
        coverage: {
            status: "missing",
            fileBytes: 0,
            startOffset: 0,
            endOffset: 0,
            scannedBytes: 0,
            oversizedLines: 0,
            reasons: []
        }
    });
    assert.match(missing, /coverage=missing/u);

    assert.equal(
        isSessionHookDenialsResponse({
            schema: SESSION_HOOK_DENIALS_SCHEMA,
            summary: {
                ...hookSummary(),
                coverage: {
                    status: "missing",
                    fileBytes: 0,
                    startOffset: 0,
                    endOffset: 0,
                    scannedBytes: 0,
                    oversizedLines: 0,
                    reasons: []
                }
            }
        }),
        true
    );
    assert.equal(
        isSessionHookDenialsResponse({
            schema: SESSION_HOOK_DENIALS_SCHEMA,
            summary: {
                ...hookSummary(),
                coverage: {
                    status: "missing",
                    fileBytes: 10,
                    startOffset: 0,
                    endOffset: 10,
                    scannedBytes: 10,
                    oversizedLines: 0,
                    reasons: []
                }
            }
        }),
        false
    );

    assert.equal(
        isSessionHookDenialsResponse({
            schema: SESSION_HOOK_DENIALS_SCHEMA,
            summary: {
                ...hookSummary(),
                coverage: {
                    status: "complete",
                    fileBytes: 512,
                    startOffset: 0,
                    endOffset: 512,
                    scannedBytes: 512,
                    oversizedLines: 0,
                    reasons: ["byte_budget"]
                }
            }
        }),
        false
    );
    assert.equal(
        isSessionHookDenialsResponse({
            schema: SESSION_HOOK_DENIALS_SCHEMA,
            summary: {
                ...hookSummary(),
                coverage: {
                    status: "partial",
                    fileBytes: 512,
                    startOffset: 0,
                    endOffset: 512,
                    scannedBytes: 512,
                    oversizedLines: 0,
                    reasons: []
                }
            }
        }),
        false
    );
});

test("diagnostics validator and text renderer support source-confirmed ACP pin attribution", () => {
    const base = report();
    const pinnedReport: SessionDiagnosticsReport = {
        ...base,
        acpPins: [
            {
                sessionId: "child-worker-1",
                parentSessionId: `local:orchestrator:repo:${SESSION_ID}`,
                acpSessionId: THREAD_ID,
                role: "worker",
                provider: "claude",
                model: "claude-sonnet-4-5",
                reasoningEffort: "high",
                transport: "acp",
                cwd: "/repo",
                createdAt: "2026-11-10T12:00:00.000Z",
                updatedAt: "2026-11-10T12:00:10.000Z",
                closedAt: null
            }
        ],
        router: [
            {
                thread: THREAD_ID,
                model: null,
                matchedBy: "acp-pin",
                pinSessionId: "child-worker-1",
                pinRole: "worker",
                pinTransport: "acp",
                requests: 0,
                byProvider: {},
                failures: [],
                providerSequence: ["claude"],
                modelSequence: ["claude-sonnet-4-5"]
            }
        ]
    };
    assert.equal(isSessionDiagnosticsReport(pinnedReport), true);
    assert.equal(
        isSessionDiagnosticsReport({
            ...pinnedReport,
            acpPins: [{ ...pinnedReport.acpPins![0]!, transport: "bogus" }]
        }),
        false
    );
    const text = renderSessionDiagnosticsReport(pinnedReport);
    assert.match(text, /acp-pin \(acp\) role=worker provider=claude model=claude-sonnet-4-5 session=child-worker-1/u);
    assert.match(text, /== acp session pins \(1\)/u);
});

test("linked goal text retains redacted suspended continuation liveness", () => {
    const goal = {
        goalId: "01900000-0000-7000-8000-000000000009",
        status: "open",
        workspace: "fixture",
        progressPercent: 20,
        stopCode: null,
        createdAt: null,
        updatedAt: null,
        budget: {
            continuationsDispatched: 0,
            maxContinuations: null,
            activeElapsedMs: null,
            maxWallTimeMinutes: null,
            consecutiveNoProgress: null,
            maxNoProgressContinuations: null
        },
        latestAttemptObserved: true,
        latestAttempt: null,
        verificationChecks: null,
        liveness: {
            waitReason: "transport_suspended",
            nextRecoveryAction: "re_enroll_saved_conversation",
            pendingSince: null,
            lastObservedAt: "2026-12-24T16:02:36.488Z",
            lastSettlementAt: null,
            overdue: false
        }
    };
    const evidence = { ...report(), linkedGoals: [goal], linkedGoalsStatus: "observed" as const };
    assert.equal(isSessionDiagnosticsReport(evidence), true);
    const text = renderSessionDiagnosticsReport(evidence);
    assert.match(text, /continuation wait=transport_suspended next=re_enroll_saved_conversation/u);
    assert.match(text, /observed-at=2026-12-24T16:02:36.488Z/u);
    assert.equal(
        isSessionDiagnosticsReport({ ...evidence, linkedGoals: [{ ...goal, liveness: { ...goal.liveness, privateDetails: "must not be here" } }] }),
        false
    );
});

test("coverage-aware native usage aggregates distinguish observed, observed-zero, partial and unavailable states", () => {
    const observed: SessionNativeUsageAggregate = {
        coverage: "observed",
        sources: ["claude_project_transcript"],
        turnsObserved: 2,
        requests: 2,
        usage: {
            coverage: "observed",
            completeRequests: 2,
            input: { observedRequests: 2, tokens: 12 },
            cacheReadInput: { observedRequests: 2, tokens: 20 },
            cacheCreationInput: { observedRequests: 2, tokens: 5 },
            output: { observedRequests: 2, tokens: 13 },
            totalTokens: 50
        }
    };
    const observedZero: SessionNativeUsageAggregate = {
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
    };
    const partial: SessionNativeUsageAggregate = {
        coverage: "partial",
        sources: ["claude_project_transcript"],
        turnsObserved: 1,
        requests: 2,
        usage: {
            coverage: "partial",
            completeRequests: 0,
            input: { observedRequests: 1, tokens: 7 },
            cacheReadInput: { observedRequests: 1, tokens: 0 },
            cacheCreationInput: { observedRequests: 0, tokens: null },
            output: { observedRequests: 1, tokens: 3 },
            totalTokens: null
        }
    };
    const unavailable: SessionNativeUsageAggregate = {
        coverage: "unavailable",
        sources: [],
        turnsObserved: 0,
        requests: 0,
        usage: {
            coverage: "unavailable",
            completeRequests: 0,
            input: { observedRequests: 0, tokens: null },
            cacheReadInput: { observedRequests: 0, tokens: null },
            cacheCreationInput: { observedRequests: 0, tokens: null },
            output: { observedRequests: 0, tokens: null },
            totalTokens: null
        }
    };
    for (const valid of [observed, observedZero, partial, unavailable]) {
        assert.equal(sessionNativeUsageAggregateSchema.safeParse(valid).success, true);
        assert.equal(isSessionDiagnosticsReport({ ...report(), aggregates: { ...aggregates(), nativeUsage: valid } }), true);
    }
    // Reject unknown-as-zero or claimed totals on partial/unavailable evidence.
    for (const invalid of [
        { ...unavailable, usage: { ...unavailable.usage, totalTokens: 0 } },
        { ...partial, usage: { ...partial.usage, totalTokens: 10 } },
        { ...observed, coverage: "partial" },
        { ...observed, sources: [] }
    ]) {
        assert.equal(sessionNativeUsageAggregateSchema.safeParse(invalid).success, false);
    }

    const fleetObserved = summarizeFleetNativeUsageTotals([observed, observedZero, unavailable]);
    assert.equal(fleetNativeUsageTotalsSchema.safeParse(fleetObserved).success, true);
    assert.equal(fleetObserved.coverage, "observed");
    assert.equal(fleetObserved.sessionsObserved, 2);
    assert.equal(fleetObserved.sessionsPartial, 0);
    assert.equal(fleetObserved.usage.totalTokens, 50);

    const fleetZero = summarizeFleetNativeUsageTotals([observedZero]);
    assert.equal(fleetZero.coverage, "observed");
    assert.equal(fleetZero.usage.totalTokens, 0);

    const fleetPartial = summarizeFleetNativeUsageTotals([observed, partial]);
    assert.equal(fleetNativeUsageTotalsSchema.safeParse(fleetPartial).success, true);
    assert.equal(fleetPartial.coverage, "partial");
    assert.equal(fleetPartial.sessionsObserved, 1);
    assert.equal(fleetPartial.sessionsPartial, 1);
    assert.equal(fleetPartial.usage.totalTokens, null);
    assert.equal(fleetPartial.usage.input.tokens, 19);

    const baseScan = fleetScan();
    const nativeRow = {
        ...baseScan.sessions[0]!,
        id: "native:claude_code:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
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
        nativeUsage: observed
    };
    const scanWithNative: SessionFleetScanResponse = {
        ...baseScan,
        sessions: [...baseScan.sessions, nativeRow],
        totals: {
            ...baseScan.totals,
            sessions: 2,
            nativeUsage: summarizeFleetNativeUsageTotals([observed])
        }
    };
    assert.equal(isSessionFleetScanResponse(scanWithNative), true);
    assert.equal(
        isSessionFleetScanResponse({
            ...scanWithNative,
            totals: { ...scanWithNative.totals, nativeUsage: undefined }
        }),
        false
    );
    const scanText = renderFleetScanReport(scanWithNative);
    assert.match(scanText, /native-usage: coverage=observed sessions=1 observed\/0 partial total=50 requests=2/u);
    assert.match(scanText, /native-tok=50\(native\)/u);
});
