import assert from "node:assert/strict";
import test from "node:test";

import {
    antigravityRouteForScope,
    antigravityRouteWindows,
    authoritativeExhaustion,
    candidateQuotaExclusion,
    exhaustedQuotaByProvider,
    isAuthoritativeQuotaScope,
    isFreshQuotaEntry,
    isQuotaAxiReport,
    type QuotaAxiProvider,
    type QuotaAxiReport,
    quotaAxiReportSchema,
    quotaEntryForCandidate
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
    assert.equal(antigravityRouteForScope("gemini"), "antigravity-gemini");
    assert.equal(antigravityRouteForScope("claude_gpt"), "antigravity-claude-gpt");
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

test("the credential lane a candidate reads is the one report names", () => {
    const published = report([agyProvider({ accountKey: "default", accountKeys: ["default"] })]);
    assert.equal(quotaEntryForCandidate(published, "antigravity-gemini")?.provider, "agy");
    // A provider the report does not carry has no lane, so it cannot be excluded.
    assert.equal(quotaEntryForCandidate(published, "codex"), null);
});
