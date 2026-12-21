import assert from "node:assert/strict";
import test from "node:test";

import {
    ANTIGRAVITY_PROVIDERS,
    antigravityRouteForScope,
    antigravityRouteWindows,
    authoritativeExhaustion,
    candidateQuotaExclusion,
    exhaustedQuotaByProvider,
    isAntigravityProvider,
    isAuthoritativeQuotaScope,
    isFreshQuotaEntry,
    isQuotaAxiReport,
    type QuotaAxiProvider,
    type QuotaAxiReport,
    quotaAxiReportSchema,
    quotaEntryForCandidate,
    routingAvailabilities
} from "../src/index.ts";

/**
A report shaped the way quota-axi publishes one: the generated-at clock, the
schema version, and one provider row per credential lane.
*/
function report(providers: readonly Partial<QuotaAxiProvider>[]): QuotaAxiReport {
    return {
        generatedAt: "2026-11-13T12:00:00.000Z",
        schemaVersion: 5,
        providers: providers.map((provider) => ({
            provider: "agy",
            windows: [],
            state: { status: "fresh", stale: false },
            ...provider
        }))
    } as QuotaAxiReport;
}

function agyProvider(overrides: Partial<QuotaAxiProvider> = {}): QuotaAxiProvider {
    return {
        provider: "agy",
        windows: [
            { id: "gemini_5h", label: "Gemini 5-hour", kind: "session" },
            { id: "gemini_weekly", label: "Gemini weekly", kind: "weekly" }
        ],
        state: { status: "fresh", stale: false },
        ...overrides
    } as QuotaAxiProvider;
}

test("the quota report schema accepts a report quota-axi publishes", () => {
    const parsed = quotaAxiReportSchema.safeParse(
        report([
            agyProvider({
                quotaSemantics: {
                    status: "known",
                    effectiveAvailability: [
                        {
                            scope: "gemini",
                            status: "known",
                            boundedBy: ["gemini_5h", "gemini_weekly"],
                            runway: {
                                status: "exhausted_now",
                                limitingWindowId: "gemini_5h",
                                usableRunwaySeconds: 0
                            }
                        }
                    ]
                }
            })
        ])
    );
    assert.equal(parsed.success, true);
});

test("quota-axi 0.1.72 can report an active plan without usage windows without excluding a candidate", () => {
    const entry = agyProvider({
        provider: "muse",
        windows: [],
        state: { status: "fresh", stale: false, reason: "usage_not_yet_reported" }
    });
    assert.equal(isQuotaAxiReport({ ...report([entry]), schemaVersion: 6 }), true);
    assert.equal(candidateQuotaExclusion(entry, { provider: "muse", model: "model" }, Date.now(), Date.now(), 10 * 60_000), null);
});

test("the quota report schema refuses a report whose read state is missing", () => {
    // A provider row without a state is not a reading: it says nothing about
    // whether the vendor answered, so it cannot support a routing decision.
    assert.equal(
        quotaAxiReportSchema.safeParse({
            generatedAt: "2026-11-13T12:00:00.000Z",
            schemaVersion: 5,
            providers: [{ provider: "agy", windows: [] }]
        }).success,
        false
    );
});

test("the quota report schema refuses a window without a period", () => {
    // A window quota-axi did not classify cannot support a routing decision, so
    // the report is refused rather than read with a guessed period.
    assert.equal(
        quotaAxiReportSchema.safeParse({
            generatedAt: "2026-11-13T12:00:00.000Z",
            schemaVersion: 5,
            providers: [
                {
                    provider: "agy",
                    windows: [{ id: "gemini_5h", label: "Gemini 5-hour" }],
                    state: { status: "fresh", stale: false }
                }
            ]
        }).success,
        false
    );
});

test("the quota report schema refuses a report that is not a report", () => {
    for (const value of [null, undefined, 42, "report", [], { providers: [] }]) assert.equal(isQuotaAxiReport(value), false);
});

test("the quota report schema keeps fields quota-axi publishes beyond the contract", () => {
    // quota-axi may publish more detail in a later release. A report that
    // carries fields this Runtime does not read is still a report.
    const parsed = quotaAxiReportSchema.safeParse({
        generatedAt: "2026-11-13T12:00:00.000Z",
        schemaVersion: 5,
        providers: [
            {
                provider: "agy",
                windows: [{ id: "gemini_5h", label: "Gemini 5-hour", kind: "session" }],
                state: { status: "fresh", stale: false },
                someLaterField: { nested: true }
            }
        ],
        someLaterTopLevelField: 1
    });
    assert.equal(parsed.success, true);
});

test("an exhausted scope is read from quota-axi's own runway verdict", () => {
    const entry = agyProvider({
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "gemini",
                    status: "known",
                    boundedBy: ["gemini_5h", "gemini_weekly"],
                    runway: {
                        status: "exhausted_now",
                        limitingWindowId: "gemini_5h",
                        usableRunwaySeconds: 0
                    }
                }
            ]
        }
    });
    const availability = entry.quotaSemantics!.effectiveAvailability[0]!;
    assert.equal(isAuthoritativeQuotaScope(entry, availability), true);
    const exhaustion = authoritativeExhaustion(entry, availability);
    assert.deepEqual(exhaustion, {
        scope: "gemini",
        limitingWindowId: "gemini_5h"
    });
});

test("an unavailable scope never excludes a candidate", () => {
    const entry = agyProvider({
        state: { status: "stale", stale: true },
        quotaSemantics: {
            status: "unknown",
            effectiveAvailability: [
                {
                    scope: "gemini",
                    status: "unknown",
                    boundedBy: ["gemini_5h"]
                }
            ]
        }
    });
    assert.equal(isFreshQuotaEntry(entry), false);
    assert.equal(
        candidateQuotaExclusion(entry, { provider: "antigravity-gemini", model: "gemini-3-pro" }, Date.now(), Date.now(), 10 * 60_000),
        null
    );
});

test("the Antigravity route each quota scope belongs to is AutoDev's own mapping", () => {
    const mappedRoutes = [antigravityRouteForScope("gemini"), antigravityRouteForScope("claude_gpt")];
    assert.deepEqual(mappedRoutes, [...ANTIGRAVITY_PROVIDERS]);
    for (const route of ANTIGRAVITY_PROVIDERS) {
        assert.equal(isAntigravityProvider(route), true);
    }
    for (const other of ["agy", "codex", "antigravity-other"]) {
        assert.equal(isAntigravityProvider(other), false);
    }
    assert.equal(antigravityRouteForScope("gemini_argon"), null);
    assert.equal(antigravityRouteForScope("all_models"), null);
});

test("the windows bound to each Antigravity route are read from the report", () => {
    const entry = agyProvider({
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "gemini",
                    status: "known",
                    boundedBy: ["gemini_5h", "gemini_weekly"]
                },
                {
                    scope: "claude_gpt",
                    status: "known",
                    boundedBy: ["claude_gpt_5h"]
                }
            ]
        }
    });
    const routes = antigravityRouteWindows(entry);
    assert.deepEqual(Array.from(routes.get("antigravity-gemini")!), ["gemini_5h", "gemini_weekly"]);
    assert.deepEqual(Array.from(routes.get("antigravity-claude-gpt")!), ["claude_gpt_5h"]);
    assert.equal(routes.size, 2);
});

test("an exhausted Antigravity scope excludes only its own route", () => {
    const published = report([
        agyProvider({
            quotaSemantics: {
                status: "known",
                effectiveAvailability: [
                    {
                        scope: "gemini",
                        status: "known",
                        boundedBy: ["gemini_5h", "gemini_weekly"],
                        runway: {
                            status: "exhausted_now",
                            limitingWindowId: "gemini_5h",
                            usableRunwaySeconds: 0
                        }
                    }
                ]
            }
        })
    ]);
    const exhausted = exhaustedQuotaByProvider(published);
    assert.deepEqual(exhausted.keys().toArray(), ["antigravity-gemini"]);
    const lane = quotaEntryForCandidate(published, "antigravity-gemini");
    assert.equal(
        candidateQuotaExclusion(lane, { provider: "antigravity-gemini", model: "gemini-3-pro" }, Date.now(), Date.now(), 10 * 60_000)?.scope,
        "gemini"
    );
    assert.equal(
        candidateQuotaExclusion(lane, { provider: "antigravity-claude-gpt", model: "claude-opus-5-5-high" }, Date.now(), Date.now(), 10 * 60_000),
        null
    );
});

/**
The Copilot row quota-axi 0.1.72 publishes: three monthly windows and no
effective availability, because it leaves their relationship unresolved.
*/
function copilotProvider(premiumRemaining: number, chatRemaining = 100): QuotaAxiProvider {
    const window = (id: string, remaining: number) => ({
        id,
        label: id.replaceAll("_", " "),
        kind: "monthly" as const,
        percentUsed: 100 - remaining,
        percentRemaining: remaining,
        resetsAt: new Date(Date.now() + 86_400_000).toISOString()
    });
    return {
        provider: "copilot",
        accountKeys: ["default"],
        windows: [window("chat", chatRemaining), window("completions", 100), window("premium_interactions", premiumRemaining)],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
            status: "unknown",
            effectiveAvailability: [],
            unresolvedWindowIds: ["chat", "completions", "premium_interactions"]
        }
    } as QuotaAxiProvider;
}

test("Copilot is exhausted by its premium-request window, not by chat or completions", () => {
    const entry = copilotProvider(0);
    const exhausted = report([entry]);
    assert.deepEqual(exhaustedQuotaByProvider(exhausted).get("copilot"), {
        scope: "all_models",
        limitingWindowId: "premium_interactions"
    });
    const exclusion = candidateQuotaExclusion(
        quotaEntryForCandidate(exhausted, "copilot"),
        { provider: "copilot", model: "claude-sonnet-5-5" },
        Date.now(),
        Date.now(),
        10 * 60_000
    );
    assert.equal(exclusion?.limitingWindowId, "premium_interactions");
    assert.equal(exclusion?.resetsAt, entry.windows[2]!.resetsAt);

    const chatOnly = report([copilotProvider(40, 0)]);
    assert.equal(exhaustedQuotaByProvider(chatOnly).size, 0);
    assert.equal(
        candidateQuotaExclusion(
            quotaEntryForCandidate(chatOnly, "copilot"),
            { provider: "copilot", model: "gpt-5" },
            Date.now(),
            Date.now(),
            10 * 60_000
        ),
        null
    );
    const live = routingAvailabilities(copilotProvider(40))[0]!;
    assert.equal(isAuthoritativeQuotaScope(copilotProvider(40), live), true);
    assert.deepEqual(live.boundedBy, ["premium_interactions"]);
});

test("Copilot without a premium-request reading has no routing scope", () => {
    const entry = { ...copilotProvider(0), windows: copilotProvider(0).windows.slice(0, 2) } as QuotaAxiProvider;
    assert.deepEqual(routingAvailabilities(entry), []);
    assert.equal(exhaustedQuotaByProvider(report([entry])).size, 0);
});

test("Claude model-family exhaustion excludes only matching model families", () => {
    const now = Date.now();
    const resetsAt = new Date(now + 60_000).toISOString();
    const entry = {
        provider: "claude",
        accountKeys: ["default"],
        state: { status: "fresh", stale: false, refreshedAt: new Date(now - 1000).toISOString() },
        windows: [
            { id: "five_hour", label: "5-hour", kind: "session", resetsAt },
            { id: "seven_day", label: "7-day", kind: "weekly", resetsAt }
        ],
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "model:opus",
                    status: "known",
                    boundedBy: ["five_hour"],
                    runway: { status: "exhausted_now", limitingWindowId: "five_hour" }
                },
                { scope: "model:sonnet", status: "known", boundedBy: ["seven_day"], runway: { status: "through_reset" } }
            ]
        }
    } as QuotaAxiProvider;

    assert.equal(candidateQuotaExclusion(entry, { provider: "claude", model: "claude-opus-4-6" }, now - 1000, now, 600_000)?.scope, "model:opus");
    assert.equal(candidateQuotaExclusion(entry, { provider: "claude", model: "opus" }, now - 1000, now, 600_000)?.scope, "model:opus");
    assert.equal(candidateQuotaExclusion(entry, { provider: "claude", model: "claude-sonnet-4-6" }, now - 1000, now, 600_000), null);
});

test("the credential lane a candidate reads is the one report names", () => {
    const published = report([agyProvider({ accountKey: "default", accountKeys: ["default"] })]);
    assert.equal(quotaEntryForCandidate(published, "antigravity-gemini")?.provider, "agy");
    // A provider the report does not carry has no lane, so it cannot be excluded.
    assert.equal(quotaEntryForCandidate(published, "codex"), null);
});
