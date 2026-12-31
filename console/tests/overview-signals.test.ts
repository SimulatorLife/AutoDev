import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
    CONTROL_API_QUALIFICATION_SCHEMA_ID,
    type ControlApiProviderRecord,
    type ControlApiProvidersResponse,
    type ControlApiQualificationResponse,
    QUALIFICATION_STATUSES,
    qualificationCounts,
    USAGE_API_SCHEMA,
    type UsageMetricsData
} from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { type OverviewReaders, readOverview } from "../app/overview/overview-reads.ts";
import type { OverviewData, OverviewProviderVerdicts } from "../src/features/overview/overview-types.ts";
import { OverviewSignals } from "../src/features/overview/OverviewSignals.ts";
import { usageSessionEntryHref } from "../src/lib/routes.ts";

const NO_CONFIG_CODE = "autodev_control_api_disabled";

const provider = (id: string, overrides: Partial<ControlApiProviderRecord> = {}): ControlApiProviderRecord =>
    ({
        id,
        route: "route",
        credential: { envKey: null, configured: true },
        disabled: false,
        health: null,
        ...overrides
    }) as unknown as ControlApiProviderRecord;

test("provider verdict counts keep disabled and unobserved providers out of Ready", async () => {
    const counts = await readProviderVerdicts({
        quotaAxi: null,
        providers: [provider("a", { disabled: true }), provider("b"), provider("c", { route: null })]
    });
    assert.equal(counts.total, 3);
    assert.equal(counts.ready, 0);
    assert.equal(counts.notObserved, 1);
    assert.equal(counts.needsAttention, 2);
    assert.equal(counts.quotaExhausted, null);
    assert.equal(counts.quotaReportedExhausted, null);
    assert.equal(counts.quotaEvidence, "missing");
});

type QuotaReport = NonNullable<ControlApiProvidersResponse["quotaAxi"]>;
type QuotaEntry = QuotaReport["providers"][number];

const exhaustedEntry = (overrides: Partial<QuotaEntry> = {}): QuotaEntry =>
    ({
        provider: "claude",
        windows: [{ id: "five_hour", label: "5-hour", kind: "session", percentRemaining: 0 }],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "all_models",
                    status: "known",
                    boundedBy: ["five_hour"],
                    limitingWindowIds: ["five_hour"],
                    runway: {
                        status: "exhausted_now",
                        usableRunwaySeconds: 0,
                        limitingWindowId: "five_hour"
                    }
                }
            ]
        },
        ...overrides
    }) as QuotaEntry;

const report = (providers: QuotaEntry[], generatedAt = new Date().toISOString()): QuotaReport => ({ generatedAt, schemaVersion: 5, providers });

const claude = provider("claude");

test("fresh quota report exhaustion is counted separately from unknown managed allocation", async () => {
    const counts = await readProviderVerdicts({
        quotaAxi: report([exhaustedEntry()]),
        providers: [claude, provider("b")]
    });
    assert.equal(counts.quotaEvidence, "fresh");
    assert.equal(counts.quotaExhausted, null);
    assert.equal(counts.quotaReportedExhausted, 1);
    assert.equal(counts.notObserved, 2);
});

test("a fresh 0% quota window with no exhausted scope yields an observed zero", async () => {
    const counts = await readProviderVerdicts({
        quotaAxi: report([
            exhaustedEntry({
                quotaSemantics: { status: "known", effectiveAvailability: [] }
            })
        ]),
        providers: [claude]
    });
    assert.equal(counts.quotaEvidence, "fresh");
    assert.equal(counts.quotaExhausted, null);
    assert.equal(counts.quotaReportedExhausted, 0);
});

test("stale, invalid-timestamp and partial quota evidence never read as a confident zero", async () => {
    const stale = await readProviderVerdicts({
        quotaAxi: report([exhaustedEntry({ state: { status: "fresh", stale: true } })]),
        providers: [claude]
    });
    assert.equal(stale.quotaEvidence, "stale");
    assert.equal(stale.quotaExhausted, null);
    assert.equal(stale.quotaReportedExhausted, null);

    const invalid = await readProviderVerdicts({
        quotaAxi: report([exhaustedEntry()], "not-a-date"),
        providers: [claude]
    });
    assert.equal(invalid.quotaEvidence, "invalid");
    assert.equal(invalid.quotaExhausted, null);
    assert.equal(invalid.quotaReportedExhausted, null);

    const partial = await readProviderVerdicts({
        quotaAxi: report([
            exhaustedEntry(),
            exhaustedEntry({
                provider: "codex",
                state: { status: "unavailable" } as never
            })
        ]),
        providers: [claude]
    });
    assert.equal(partial.quotaEvidence, "partial");
    assert.equal(partial.quotaExhausted, null);
    assert.equal(partial.quotaReportedExhausted, 1);
});

test("exhausted count is classified by typed verdict, not label", async () => {
    const counts = await readProviderVerdicts({
        quotaAxi: report([exhaustedEntry()]),
        providers: [
            claude,
            provider("signed-out", {
                credential: { envKey: "Quota exhausted", configured: false }
            } as never)
        ]
    });
    assert.equal(counts.quotaExhausted, null);
    assert.equal(counts.quotaReportedExhausted, 1);
    assert.equal(counts.needsAttention, 1);
});

test("managed quota-block count requires complete Runtime allocation coverage independently of reports", async () => {
    const blocked = provider("claude", {
        routingQuota: {
            models: [
                {
                    model: "claude-opus-4-7",
                    exclusion: {
                        source: "quota-axi",
                        scope: "all_models",
                        limitingWindowId: "five_hour",
                        resetsAt: null
                    }
                }
            ]
        }
    });
    const allowed = provider("codex", { routingQuota: { models: [{ model: "gpt-6-luna", exclusion: null }] } });
    const complete = await readProviderVerdicts({ quotaAxi: null, providers: [blocked, allowed] });
    assert.equal(complete.quotaExhausted, 1);
    assert.equal(complete.quotaReportedExhausted, null);
    assert.equal(complete.notObserved, 1, "null exclusion without health is not Ready");
    assert.equal(complete.ready, 0);
    const partial = await readProviderVerdicts({ quotaAxi: report([exhaustedEntry()]), providers: [blocked, provider("codex")] });
    assert.equal(partial.quotaExhausted, null, "partial allocation coverage cannot certify a total");
    assert.equal(partial.quotaReportedExhausted, 1);
    const observedZero = await readProviderVerdicts({ quotaAxi: report([exhaustedEntry()]), providers: [allowed] });
    assert.equal(observedZero.quotaExhausted, 0);
    assert.equal(observedZero.quotaReportedExhausted, 0, "report counts are restricted to displayed providers");

    const cooldown = provider("claude", {
        ...blocked,
        health: {
            cooldown: { kind: "hard", failureClass: "quota_exhausted", until: "2026-12-31T00:00:00.000Z", resetsAt: null, lastResortEligible: false }
        } as ControlApiProviderRecord["health"]
    });
    const held = await readProviderVerdicts({ quotaAxi: report([exhaustedEntry()]), providers: [cooldown] });
    assert.equal(held.quotaExhausted, 0, "request hold remains the independent primary status");
    assert.equal(held.quotaReportedExhausted, 1);
    assert.equal(held.unavailable, 1);
    assert.equal(held.notObserved, 0);
});

test("without a Control API credential the control sources are not configured, never empty", async () => {
    const data = await readOverview(null);
    for (const source of [data.liveActivity, data.providers, data.failures, data.qualification]) {
        assert.deepEqual(source, {
            status: "not-configured",
            code: NO_CONFIG_CODE,
            message: "The Control API credential is not configured."
        });
    }
});

const METRICS = {
    logicalRequests: 12,
    physicalAttempts: 0,
    failedAttempts: null,
    mcpErrors: 3,
    p95LatencyMs: 1234.4,
    estimatedCostUsd: 1.5
} as unknown as UsageMetricsData;

const OK_PROVIDER_VERDICTS: OverviewProviderVerdicts = {
    total: 5,
    ready: 2,
    quotaExhausted: 1,
    quotaReportedExhausted: 2,
    notObserved: 1,
    unavailable: 1,
    needsAttention: 0,
    quotaEvidence: "fresh"
};

const EMPTY_QUALIFICATION: ControlApiQualificationResponse = {
    schema: CONTROL_API_QUALIFICATION_SCHEMA_ID,
    readOnly: true,
    generation: "gen-1",
    stale: false,
    run: null
};

const OK_DATA: OverviewData = {
    liveActivity: {
        status: "ok",
        data: {
            activeSessions: {
                schema: "autodev-usage-active-sessions-v3",
                lifecycle: "ready",
                lifecycleChangedAt: null,
                activeSessions: 4,
                identifiedSessionCount: 2,
                activeSubagentThreads: 5,
                inFlightRequests: 0,
                sessionIdentities: [
                    {
                        sessionId: "session-desktop",
                        state: "active",
                        lastActivityAt: 10,
                        provider: "codex",
                        model: "fixture-model",
                        role: "default",
                        clientSurface: "codex_desktop"
                    },
                    {
                        sessionId: "session-chatgpt",
                        state: "user_wait",
                        lastActivityAt: 20,
                        provider: "opencli-chatgpt",
                        model: null,
                        role: null,
                        clientSurface: "chatgpt"
                    }
                ],
                sessionIdentitiesPartial: false,
                unattributedLiveActivityCount: 1
            },
            liveAgents: null
        }
    },
    providers: { status: "ok", data: OK_PROVIDER_VERDICTS },
    failures: {
        status: "ok",
        data: {
            scannedSessions: 3,
            scanLimit: 10,
            toolFailureSessionsObserved: 3,
            routerFailureSessionsObserved: 3,
            failureSessionsObserved: 3,
            toolFailures: 2,
            routerFailures: 1,
            failingSessionCount: 1,
            failingSessions: [
                {
                    id: "sess-1",
                    lastWrite: "2026-11-19T10:30:00.000Z",
                    toolFailures: 2,
                    routerFailures: 1
                }
            ]
        }
    },
    telemetry: { status: "ok", data: METRICS },
    qualification: { status: "ok", data: EMPTY_QUALIFICATION }
};

test("a host session the operator runs directly reads its role as not applicable, not unobserved", () => {
    const activity = OK_DATA.liveActivity;
    assert.equal(activity.status, "ok");
    const data: OverviewData = {
        ...OK_DATA,
        liveActivity: {
            status: "ok",
            data: {
                ...activity.data,
                activeSessions: {
                    ...activity.data.activeSessions,
                    identifiedSessionCount: 1,
                    sessionIdentities: [
                        {
                            sessionId: "native:claude_code:session-host",
                            state: "user_wait",
                            lastActivityAt: 30,
                            provider: "anthropic",
                            model: "claude-opus-5-5",
                            role: null,
                            clientSurface: "claude_code"
                        }
                    ]
                }
            }
        }
    };
    const html = renderToStaticMarkup(React.createElement(OverviewSignals, { data }));
    assert.match(html, /Not applicable \(unmanaged host\)/u);
    assert.match(html, />anthropic</u);
    assert.match(html, />claude-opus-5-5</u);
});

test("overview prioritizes unified live sessions and renders linked rows, verdicts, failures and telemetry", () => {
    const html = renderToStaticMarkup(React.createElement(OverviewSignals, { data: OK_DATA }));
    assert.match(html, /Sessions<\/dt><dd[^>]*>2\+</u);
    assert.doesNotMatch(html, /Active runtime sessions|Identified sessions/u);
    assert.match(html, /href="\/usage\?sessionId=session-desktop"/u);
    assert.match(html, /href="\/usage\?sessionId=session-chatgpt"/u);
    assert.doesNotMatch(html, /Native Tasks/u);
    assert.match(html, /Running agents<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/u);
    assert.match(html, /In-flight requests<\/dt><dd[^>]*>0</u);
    assert.match(html, /Some activity has no session ID/u);
    assert.match(html, /Quota blocked<\/dt><dd[^>]*>1</u);
    assert.match(html, /Quota reports exhausted<\/dt><dd[^>]*>2</u);
    assert.match(html, /Ready<\/dt><dd[^>]*>2</u);
    assert.match(html, /href="\/usage\?sessionId=sess-1"/u);
    assert.match(html, /aria-label="Open Usage for session ses…1"/u);
    assert.match(html, />ses…1<\/a>/u);
    assert.match(html, /<time[^>]*dateTime="2026-11-19T10:30:00.000Z"/u);
    assert.match(html, />2026-11-19 10:30:00 UTC<\/time>/u);
    assert.match(html, /Failed attempts<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/u);
    assert.match(html, /Provider attempts<\/dt><dd[^>]*>0</u);
    assert.doesNotMatch(html, /up to 5 minutes old|These are separate measurements|Bounded scan of/u);
});

test("live session navigation and columns have a shared owner outside both features", () => {
    const overview = readFileSync(new URL("../src/features/overview/OverviewSignals.ts", import.meta.url), "utf8");
    const usage = readFileSync(new URL("../src/features/usage/UsageView.ts", import.meta.url), "utf8");
    const columns = readFileSync(new URL("../src/components/tables/live-session-columns.ts", import.meta.url), "utf8");
    const sessionLink = readFileSync(new URL("../src/components/navigation/EntityLink.ts", import.meta.url), "utf8");
    for (const source of [overview, usage]) {
        assert.match(source, /components\/tables\/live-session-columns\.ts/u);
    }
    assert.doesNotMatch(overview, /\.\.\/usage\//u);
    assert.doesNotMatch(columns, /features\//u);
    assert.match(columns, /SessionIdentityLink/u);
    assert.match(sessionLink, /usageSessionEntryHref\(sessionId\)/u);
    assert.match(columns, /redactedSessionLabel\(session\.sessionId\)/u);
    assert.equal(usageSessionEntryHref("native:chatgpt:a/b?c"), "/usage?sessionId=native%3Achatgpt%3Aa%2Fb%3Fc");
});

test("overview distinguishes an idle runtime from incomplete or unavailable session evidence", () => {
    if (OK_DATA.liveActivity.status !== "ok") throw new Error("Missing fixture");
    const live = OK_DATA.liveActivity.data;
    const render = (activeSessions: typeof live.activeSessions) =>
        renderToStaticMarkup(
            React.createElement(OverviewSignals, {
                data: { ...OK_DATA, liveActivity: { status: "ok", data: { ...live, activeSessions } } }
            })
        );
    const idle = render({ ...live.activeSessions, identifiedSessionCount: 0, sessionIdentities: [], unattributedLiveActivityCount: 0 });
    assert.match(idle, /Sessions<\/dt><dd[^>]*>0</u);
    assert.match(idle, /No active sessions/u);
    const unavailable = render({
        ...live.activeSessions,
        identifiedSessionCount: null,
        sessionIdentities: null,
        sessionIdentitiesPartial: null,
        unattributedLiveActivityCount: null
    });
    assert.match(unavailable, /Sessions<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/u);
    assert.match(unavailable, /Session list unavailable/u);
    assert.doesNotMatch(unavailable, /No active sessions/u);
    const truncated = render({
        ...live.activeSessions,
        identifiedSessionCount: 120,
        sessionIdentitiesPartial: true,
        unattributedLiveActivityCount: 0
    });
    assert.match(truncated, /Sessions<\/dt><dd[^>]*>120</u);
    assert.match(truncated, /Showing 2 of 120 sessions/u);
});

test("overview marks unusable quota counts not observed without redundant explanations", () => {
    const render = (quotaEvidence: "stale" | "invalid" | "missing") =>
        renderToStaticMarkup(
            React.createElement(OverviewSignals, {
                data: {
                    ...OK_DATA,
                    providers: {
                        status: "ok",
                        data: {
                            ...OK_PROVIDER_VERDICTS,
                            quotaExhausted: null,
                            quotaReportedExhausted: null,
                            quotaEvidence
                        }
                    }
                }
            })
        );
    assert.match(render("stale"), /Quota blocked<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/u);
    assert.match(render("stale"), /Quota reports exhausted<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/u);
    assert.match(render("invalid"), /Quota reports exhausted<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/u);
    assert.match(render("missing"), /Quota reports exhausted<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/u);
    assert.doesNotMatch(render("stale"), /Quota reports exhausted<\/dt><dd[^>]*>0</u);
});

test("overview unavailable notices are not live regions and the failure list has an explicit role", () => {
    const html = renderToStaticMarkup(
        React.createElement(OverviewSignals, {
            data: {
                ...OK_DATA,
                providers: { status: "unavailable", code: "c", message: "m" }
            }
        })
    );
    assert.doesNotMatch(html, /role="status"/u);
    const ok = renderToStaticMarkup(React.createElement(OverviewSignals, { data: OK_DATA }));
    assert.match(ok, /<ul[^>]*role="list"/u);
    assert.doesNotMatch(ok, /by write time, not a time window/u);
    assert.doesNotMatch(ok, /24[- ]hour[^.]*rollout/iu);
});

test("overview keeps unavailable sources separate from zero", () => {
    const html = renderToStaticMarkup(
        React.createElement(OverviewSignals, {
            data: {
                ...OK_DATA,
                providers: {
                    status: "unavailable",
                    code: "autodev_control_api_timeout",
                    message: "slow"
                },
                telemetry: {
                    status: "not-configured",
                    code: "autodev_usage_credentials_disabled",
                    message: "missing"
                }
            }
        })
    );
    assert.match(html, /data-overview-source-status="unavailable"/u);
    assert.match(html, /data-overview-source-status="not-configured"/u);
    assert.match(html, /autodev_control_api_timeout/u);
    assert.doesNotMatch(html, /data-overview-signal="providers"[\s\S]*Ready<\/dt>[\s\S]*Telemetry/u);
});

const CONFIG = { baseUrl: "http://control.test", token: "t" } as never;

const ok = <T>(data: T) => ({ kind: "ok" as const, data });

const MCP_RUNTIME = { publishedAt: "2026-10-05T12:00:00.000Z", servers: [] };

function readers() {
    const calls = { runtime: 0, mcpRuntime: 0, providers: 0, fleetScan: 0, telemetry: 0, qualification: 0 };
    const started: string[] = [];
    const gate = Promise.withResolvers<void>();
    const slow =
        <A extends unknown[], R>(name: keyof typeof calls, value: () => R) =>
        async (..._arguments: A): Promise<Awaited<R>> => {
            calls[name] += 1;
            started.push(name);
            if (started.length === Object.keys(calls).length) gate.resolve();
            // Resolves only once all sources have started: proves parallelism.
            await gate.promise;
            return value() as Awaited<R>;
        };
    const result = {
        runtime: slow("runtime", () =>
            ok({
                lifecycle: { state: "ready", changedAt: "x", draining: false },
                concurrency: { activeSessions: 0, activeSubagentThreads: 3 },
                inFlightRequestCount: 0,
                liveAgents: null,
                liveSessions: null
            })
        ),
        mcpRuntime: slow("mcpRuntime", () => ok(MCP_RUNTIME)),
        providers: slow("providers", () =>
            ok({
                quotaAxi: null,
                providers: [provider("a"), provider("b", { disabled: true })]
            })
        ),
        fleetScan: slow("fleetScan", () =>
            ok({
                limit: 10,
                totals: { sessions: 3, rolloutSessionsObserved: 2, routerSessionsObserved: 2 },
                sessions: [
                    { id: "quiet", lastWrite: "w", toolFailures: 0, routerFailures: 0 },
                    { id: "bad", lastWrite: "w", toolFailures: 2, routerFailures: 1 },
                    { id: "native", lastWrite: "w", toolFailures: null, routerFailures: null }
                ]
            })
        ),
        telemetry: slow("telemetry", () => ({
            kind: "ok",
            data: {
                schema: USAGE_API_SCHEMA,
                scope: "snapshot",
                status: "ok",
                observedAt: "2026-10-05T12:00:00.000Z",
                data: { metrics: METRICS }
            }
        })),
        qualification: slow("qualification", () => ok(EMPTY_QUALIFICATION))
    } as unknown as OverviewReaders;
    return { calls, result };
}

async function readProviderVerdicts(response: Pick<ControlApiProvidersResponse, "quotaAxi" | "providers">): Promise<OverviewProviderVerdicts> {
    const { result } = readers();
    const data = await readOverview(CONFIG, {
        ...result,
        providers: async (...arguments_: Parameters<OverviewReaders["providers"]>) => {
            await result.providers(...arguments_);
            return ok(response as ControlApiProvidersResponse);
        }
    });
    if (data.providers.status !== "ok") assert.fail("the providers read did not produce a verdict projection");
    return data.providers.data;
}

test("readOverview reads each source once, in parallel, and projects values", async () => {
    const { calls, result } = readers();
    const data = await readOverview(CONFIG, result);
    assert.deepEqual(calls, {
        runtime: 1,
        mcpRuntime: 1,
        providers: 1,
        fleetScan: 1,
        telemetry: 1,
        qualification: 1
    });
    assert.equal(data.mcpLiveProjection?.runtime, MCP_RUNTIME);
    assert.equal(data.liveActivity.status, "ok");
    if (data.liveActivity.status === "ok") {
        // Observed zero stays zero; a missing agent source stays null.
        assert.equal(data.liveActivity.data.activeSessions.activeSessions, 0);
        assert.equal(data.liveActivity.data.activeSessions.activeSubagentThreads, 3);
        assert.equal(data.liveActivity.data.liveAgents, null);
    }
    assert.equal(data.providers.status === "ok" && data.providers.data.total, 2);
    assert.equal(data.providers.status === "ok" && data.providers.data.needsAttention, 1);
    assert.equal(data.failures.status === "ok" && data.failures.data.failingSessionCount, 1);
    assert.equal(data.failures.status === "ok" && data.failures.data.toolFailures, 2);
    assert.equal(data.failures.status === "ok" && data.failures.data.failureSessionsObserved, 2);
    assert.equal(data.failures.status === "ok" && data.failures.data.scannedSessions, 3);
    assert.equal(data.telemetry.status === "ok" && data.telemetry.data, METRICS);
    assert.equal(data.qualification.status === "ok" && data.qualification.data, EMPTY_QUALIFICATION);
});

test("readOverview keeps failed and thrown sources unavailable, not zero", async () => {
    const { result } = readers();
    const data = await readOverview(CONFIG, {
        ...result,
        runtime: async () => ({
            kind: "http-error",
            status: 503,
            code: "x",
            message: "busy"
        }),
        mcpRuntime: async () => ({ kind: "unreachable", message: "gateway down" }),
        providers: async () => ({
            kind: "unreachable",
            message: "down"
        }),
        fleetScan: async () => {
            throw new Error("boom");
        },
        telemetry: async () => ({ kind: "unreachable" }),
        qualification: async () => ({ kind: "unreachable", message: "qualification down" })
    } as unknown as OverviewReaders);
    assert.equal(data.liveActivity.status, "unavailable");
    assert.equal(data.mcpLiveProjection, undefined);
    assert.equal(data.providers.status, "unavailable");
    assert.equal(data.failures.status, "unavailable");
    assert.equal(data.failures.status === "unavailable" && data.failures.message, "boom");
    assert.equal(data.telemetry.status, "unavailable");
    assert.equal(data.qualification.status, "unavailable");
});

test("Overview page mounts the shared live projection provider", () => {
    // The Overview carries the fleet scan and twenty-four hour Usage
    // aggregation, so the live Runtime state has its own shared poll owner.
    const pageSource = readFileSync(new URL("../app/overview/page.tsx", import.meta.url), "utf8");
    assert.match(pageSource, /RuntimeLiveProjectionProvider/u, "the live Runtime state has one projection owner");
});

test("qualification distinguishes all recorded verdicts, stale generations and missing evidence", () => {
    const timestamp = "2026-11-19T10:30:00.000Z";
    const run: NonNullable<ControlApiQualificationResponse["run"]> = {
        runId: "run-1",
        generation: "gen-1",
        startedAt: timestamp,
        completedAt: timestamp,
        status: "failed",
        areas: ["runtime"],
        counts: qualificationCounts(QUALIFICATION_STATUSES),
        checks: QUALIFICATION_STATUSES.map((status) => ({
            id: status,
            area: "runtime",
            title: `Check ${status}`,
            status,
            generation: "gen-1",
            observedAt: timestamp,
            remediation: "Inspect evidence"
        }))
    };
    const render = (data: ControlApiQualificationResponse) =>
        renderToStaticMarkup(React.createElement(OverviewSignals, { data: { ...OK_DATA, qualification: { status: "ok", data } } }));
    const current = render({ ...EMPTY_QUALIFICATION, run });
    assert.match(current, /data-qualification-current="true"/u);
    for (const status of QUALIFICATION_STATUSES) {
        assert.match(current, new RegExp(`data-qualification-status="${status}"`, "u"));
    }
    assert.match(current, /Inspect evidence/u);
    assert.match(current, /Partial qualification. Areas not selected:/u);
    const stale = render({ ...EMPTY_QUALIFICATION, generation: "gen-2", stale: true, run });
    assert.match(stale, /data-qualification-current="false"/u);
    assert.match(stale, /current installation is not qualified/u);
    assert.match(render({ ...EMPTY_QUALIFICATION, run: { ...run, completedAt: null } }), /Incomplete run/u);
    assert.match(render(EMPTY_QUALIFICATION), /No qualification run recorded/u);
    const unavailable = renderToStaticMarkup(
        React.createElement(OverviewSignals, {
            data: { ...OK_DATA, qualification: { status: "unavailable", code: "qualification_unreachable", message: "Service down" } }
        })
    );
    assert.match(unavailable, /qualification_unreachable/u);
    assert.doesNotMatch(unavailable, /No qualification run recorded/u);
});

test("qualification shows what did not pass before the passed checks and never reads missing evidence as passed", () => {
    const observedAt = "2026-12-30T10:00:00.000Z";
    const render = (statuses: readonly (typeof QUALIFICATION_STATUSES)[number][], completedAt: string | null = observedAt) => {
        const run: NonNullable<ControlApiQualificationResponse["run"]> = {
            runId: "run-1",
            generation: "generation-1",
            startedAt: observedAt,
            completedAt,
            status: "passed",
            areas: ["runtime"],
            counts: qualificationCounts(statuses),
            checks: statuses.map((status, index) => ({
                id: `check-${index}`,
                area: "runtime",
                title: `Check ${index}`,
                status,
                generation: "generation-1",
                observedAt,
                remediation: `Fix ${index}`
            }))
        };
        const data = { ...EMPTY_QUALIFICATION, generation: "generation-1", stale: false, run };
        const html = renderToStaticMarkup(React.createElement(OverviewSignals, { data: { ...OK_DATA, qualification: { status: "ok", data } } }));
        const disclosureAt = html.indexOf("<details");
        assert.ok(disclosureAt !== -1);
        return { html, visible: html.slice(0, disclosureAt), onDemand: html.slice(disclosureAt) };
    };
    const order = (html: string) => Array.from(html.matchAll(/data-qualification-status="([^"]+)"/gu), (match) => match[1]);

    const mixed = render(["passed", "unsupported", "untested", "blocked", "failed", "passed"]);
    assert.deepEqual(order(mixed.visible), ["failed", "blocked", "untested", "unsupported"]);
    assert.deepEqual(order(mixed.onDemand), ["passed", "passed"]);
    assert.match(mixed.visible, /data-qualification-verdict="failed"/u);
    assert.match(mixed.visible, /The recorded report says Passed, but its checks do not support that/u);
    assert.match(mixed.visible, /Remediation: Fix 4/u);
    assert.doesNotMatch(mixed.visible, /run-1/u);
    assert.match(mixed.onDemand, /run-1/u);

    const empty = render([]);
    assert.match(empty.visible, /data-qualification-verdict="untested"/u);
    assert.match(render(["passed"], null).visible, /Incomplete run/u);
    assert.match(render(["passed"]).visible, /data-qualification-verdict="passed"/u);
});
