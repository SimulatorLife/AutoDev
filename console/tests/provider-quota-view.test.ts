import assert from "node:assert/strict";
import test from "node:test";

import { type ControlApiProviderRecord, type ControlApiProvidersResponse, exhaustedQuotaByProvider } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ProviderModelDiscoveryState } from "../src/features/providers/provider-model-discovery.ts";
import { ProviderDetailView } from "../src/features/providers/ProviderDetailView.ts";
import { providerQuotaView } from "../src/features/providers/ProviderQuota.ts";
import { ProvidersView } from "../src/features/providers/ProvidersView.ts";
import type { ObservedProjectCatalog } from "../src/lib/observed-project-context.ts";
import { fetchProviders } from "../src/lib/server/control-api.ts";

const emptyDiscovery: ProviderModelDiscoveryState = {
    status: "unavailable",
    message: "No provider model discovery was observed."
};

const ANTIGRAVITY_ROW_IDS = ["antigravity-gemini", "antigravity-claude-gpt"] as const;

const EMPTY_OBSERVED_PROJECT_CATALOG: ObservedProjectCatalog = { readOnly: true, status: "available", projects: [] };

type QuotaAxiProvider = NonNullable<ControlApiProvidersResponse["quotaAxi"]>["providers"][number];

const NO_CONVERGENCE = {
    convergence: "not-observed" as const,
    desiredGeneration: null,
    observedGeneration: null,
    lastApplyAt: null,
    lastObservationAt: null,
    lastError: null,
    explanation: "Not observed."
};

function providerRecord(id: string): ControlApiProviderRecord {
    const role = {
        priority: "disabled" as const,
        model: null,
        mutable: false,
        convergence: NO_CONVERGENCE
    };
    return {
        id,
        links: { usage: null, documentation: null },
        route: null,
        credential: { envKey: null, configured: false },
        disabled: false,
        roles: { orchestrator: role, subagent: role },
        agentLimits: null,
        agentModels: [],
        models: [],
        priorities: [],
        orchestratorReasoningEffort: null,
        health: null,
        reconciliation: { status: NO_CONVERGENCE, history: [] }
    } as unknown as ControlApiProviderRecord;
}

function healthyProviderRecord(id: string): ControlApiProviderRecord {
    return {
        ...providerRecord(id),
        route: { pattern: ".*", baseUrl: "https://example.test", healthUrl: null },
        credential: { envKey: null, configured: true },
        health: {
            cooldown: null,
            failureStreak: 0,
            probeFailureStreak: 0,
            lastCheck: null,
            inFlightRequests: 0,
            activeAgents: 0,
            attempts: 1,
            successes: 1,
            failures: 0,
            lastSuccessAt: new Date().toISOString(),
            lastFailure: null
        }
    } as unknown as ControlApiProviderRecord;
}

function exhaustedQuotaProvider(overrides: Partial<QuotaAxiProvider> = {}): QuotaAxiProvider {
    return {
        provider: "claude",
        windows: [
            {
                id: "five_hour",
                label: "5-hour",
                kind: "session",
                percentRemaining: 0
            }
        ],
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
    };
}

function quotaReport(
    providers: readonly QuotaAxiProvider[],
    generatedAt = new Date().toISOString()
): NonNullable<ControlApiProvidersResponse["quotaAxi"]> {
    return { generatedAt, schemaVersion: 5, providers: [...providers] };
}

function renderProvidersView(
    quotaAxi: NonNullable<ControlApiProvidersResponse["quotaAxi"]> | null,
    providerIds: readonly string[] = [...ANTIGRAVITY_ROW_IDS, "codex"],
    providerRecords: readonly ControlApiProviderRecord[] = providerIds.map(providerRecord)
): string {
    const response = {
        schema: "autodev-control-providers-v5",
        orchestratorTier: "orchestrator",
        tiers: [],
        providers: providerRecords,
        quotaAxi
    } as unknown as ControlApiProvidersResponse;
    return renderToStaticMarkup(
        React.createElement(ProvidersView, {
            providers: response,
            models: { status: "unavailable", message: "Not observed" },
            modelDiscovery: emptyDiscovery,
            observedProjectCatalog: EMPTY_OBSERVED_PROJECT_CATALOG
        })
    );
}

test("Providers surfaces observed projects separately without associating them with a provider", () => {
    const catalog: ObservedProjectCatalog = {
        readOnly: true,
        status: "available",
        projects: [
            {
                projectId: "project_provider_context",
                repositoryIds: ["provider-alpha"],
                checkouts: [
                    {
                        checkoutId: "checkout_provider_context",
                        checkoutRoot: "/workspaces/provider-context",
                        branch: "main",
                        identityKind: "git"
                    }
                ]
            }
        ]
    };
    const providers = {
        schema: "autodev-control-providers-v5",
        orchestratorTier: "orchestrator",
        tiers: [],
        providers: [providerRecord("provider-alpha")],
        quotaAxi: null
    } as unknown as ControlApiProvidersResponse;
    const markup = renderToStaticMarkup(
        React.createElement(ProvidersView, {
            providers,
            models: { status: "unavailable", message: "Not observed" },
            modelDiscovery: emptyDiscovery,
            observedProjectCatalog: catalog
        })
    );
    const context = markup.slice(markup.indexOf('data-section="observed-project-context"'));

    assert.match(context, /project_provider_context/u);
    assert.match(context, /checkout_provider_context/u);
    assert.match(context, /independent of provider configuration/u);
    assert.match(context, /no provider-to-project relationship is published/u);
    assert.ok(!context.includes('href="/providers/provider-alpha"'));

    const detailMarkup = renderToStaticMarkup(
        React.createElement(ProviderDetailView, {
            provider: providerRecord("provider-alpha"),
            tiers: [],
            orchestratorTier: "orchestrator",
            models: [],
            modelDiscovery: emptyDiscovery,
            usagePanel: null,
            observedProjectCatalog: catalog
        })
    );
    const detailContext = detailMarkup.slice(detailMarkup.indexOf('data-section="observed-project-context"'));
    assert.match(detailContext, /project_provider_context/u);
    assert.match(detailContext, /no provider-to-project relationship is published/u);
    assert.ok(!detailContext.includes('href="/providers/provider-alpha"'));
});

test("a fresh exhausted collector report does not establish managed readiness", () => {
    const markup = renderProvidersView(quotaReport([exhaustedQuotaProvider()]), ["claude"], [healthyProviderRecord("claude")]);
    const row = rowFor(markup, "claude");

    assert.match(row, /data-status="not-observed"/u);
    assert.match(row, />Quota report exhausted</u);
    assert.match(row, /bg-neutral/u);
    assert.match(
        row,
        /title="Quota report exhausted — Reported quota scope all_models is exhausted \(limiting window: five_hour\)\. Runtime allocation quota exclusion was not observed. The report alone does not establish the managed account(?:'|&#x27;)s quota or route readiness\."/u
    );
    assert.doesNotMatch(row, />Ready</u);
    assert.match(markup, /data-stat-grid="4">[\s\S]*?<dt[^>]*>Ready<\/dt>[\s\S]*?data-not-observed="true"/u);
});

test("an exhausted Copilot premium-request allowance is not Ready while chat and completions remain", () => {
    const copilot: QuotaAxiProvider = {
        provider: "copilot",
        windows: [
            { id: "chat", label: "chat", kind: "monthly", percentUsed: 0, percentRemaining: 100 },
            { id: "completions", label: "completions", kind: "monthly", percentUsed: 0, percentRemaining: 100 },
            { id: "premium_interactions", label: "premium interactions", kind: "monthly", percentUsed: 100, percentRemaining: 0 }
        ],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
            status: "unknown",
            effectiveAvailability: [],
            unresolvedWindowIds: ["chat", "completions", "premium_interactions"]
        }
    };
    const row = rowFor(renderProvidersView(quotaReport([copilot]), ["copilot"], [healthyProviderRecord("copilot")]), "copilot");

    assert.match(row, />Quota report exhausted</u);
    assert.match(row, /limiting window: premium_interactions/u);
    assert.doesNotMatch(row, />Ready</u);
});

test("quota status ignores raw percentages, stale or unknown scopes, and unrecognized limiters", () => {
    const unknownScope = exhaustedQuotaProvider({
        quotaSemantics: {
            status: "unknown",
            effectiveAvailability: [
                {
                    scope: "all_models",
                    status: "unknown",
                    boundedBy: ["five_hour"],
                    runway: {
                        status: "exhausted_now",
                        limitingWindowId: "five_hour"
                    }
                }
            ]
        }
    });
    const conflict = exhaustedQuotaProvider({
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "all_models",
                    status: "known",
                    boundedBy: ["five_hour"],
                    boundConflict: {
                        exhaustedWindowIds: ["five_hour"],
                        liveWindowIds: ["other"]
                    },
                    runway: {
                        status: "exhausted_now",
                        limitingWindowId: "five_hour"
                    }
                }
            ]
        }
    });
    const mismatchedLimiter = exhaustedQuotaProvider({
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "all_models",
                    status: "known",
                    boundedBy: [],
                    runway: {
                        status: "exhausted_now",
                        limitingWindowId: "five_hour"
                    }
                }
            ]
        }
    });
    const stale = exhaustedQuotaProvider({
        state: { status: "stale", stale: true }
    });
    const unknownLimiter = exhaustedQuotaProvider({
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "all_models",
                    status: "known",
                    boundedBy: ["not_reported"],
                    runway: {
                        status: "exhausted_now",
                        limitingWindowId: "not_reported"
                    }
                }
            ]
        }
    });

    for (const entry of [stale, unknownScope, conflict, mismatchedLimiter, unknownLimiter]) {
        assert.equal(exhaustedQuotaByProvider(quotaReport([entry])).has("claude"), false);
    }
    const exhaustedProvider = exhaustedQuotaProvider();
    assert.equal(exhaustedQuotaByProvider(quotaReport([exhaustedProvider], "bad")).size, 0);
    // A raw zero percentage is not an exhaustion verdict without known runway.
    const unknownQuotaProvider = exhaustedQuotaProvider({
        quotaSemantics: { status: "unknown", effectiveAvailability: [] }
    });
    assert.equal(exhaustedQuotaByProvider(quotaReport([unknownQuotaProvider])).size, 0);
});

test("quota status ignores non-routing and single-model scopes when provider-wide routing is not exhausted", () => {
    const nonRoutingCodex: QuotaAxiProvider = {
        provider: "codex",
        windows: [
            { id: "weekly", label: "Weekly", kind: "weekly", percentRemaining: 60 },
            {
                id: "code_review_weekly",
                label: "Code review",
                kind: "weekly",
                percentRemaining: 0
            }
        ],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "all_models",
                    status: "known",
                    boundedBy: ["weekly"],
                    runway: { status: "through_reset" }
                },
                {
                    scope: "code_review",
                    status: "known",
                    boundedBy: ["code_review_weekly"],
                    runway: {
                        status: "exhausted_now",
                        limitingWindowId: "code_review_weekly"
                    }
                }
            ]
        }
    };
    const singleModelClaude: QuotaAxiProvider = {
        provider: "claude",
        windows: [
            {
                id: "five_hour",
                label: "5-hour",
                kind: "session",
                percentRemaining: 50
            },
            { id: "model:opus", label: "Opus", kind: "model", percentRemaining: 0 }
        ],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "all_models",
                    status: "known",
                    boundedBy: ["five_hour"],
                    runway: { status: "through_reset" }
                },
                {
                    scope: "model:opus",
                    status: "known",
                    boundedBy: ["five_hour", "model:opus"],
                    runway: { status: "exhausted_now", limitingWindowId: "model:opus" }
                }
            ]
        }
    };
    const toolsZai: QuotaAxiProvider = {
        provider: "zai",
        windows: [{ id: "mcp_month", label: "MCP", kind: "monthly", percentRemaining: 0 }],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "tools",
                    status: "known",
                    boundedBy: ["mcp_month"],
                    runway: { status: "exhausted_now", limitingWindowId: "mcp_month" }
                }
            ]
        }
    };
    const exhausted = exhaustedQuotaByProvider(quotaReport([nonRoutingCodex, singleModelClaude, toolsZai]));
    assert.equal(exhausted.size, 0);
});

test("MiniMax reports exhaustion of either window without claiming a managed allocation block", () => {
    const weeklyClaude = exhaustedQuotaProvider({
        windows: [
            {
                id: "five_hour",
                label: "5-hour",
                kind: "session",
                percentRemaining: 100
            },
            { id: "seven_day", label: "7-day", kind: "weekly", percentRemaining: 0 }
        ],
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "all_models",
                    status: "known",
                    boundedBy: ["five_hour", "seven_day"],
                    runway: { status: "exhausted_now", limitingWindowId: "seven_day" }
                }
            ]
        }
    });
    // MiniMax meters its routed capacity only per model family: its sole
    // \`model:general\` scope is the whole provider.
    const modelScopedMinimax: QuotaAxiProvider = {
        provider: "minimax",
        windows: [
            {
                id: "model:general:5h",
                label: "general 5h",
                kind: "model",
                percentRemaining: 100
            },
            {
                id: "model:general:7d",
                label: "general 7d",
                kind: "model",
                percentRemaining: 0
            }
        ],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "model:general",
                    status: "known",
                    boundedBy: ["model:general:5h", "model:general:7d"],
                    runway: {
                        status: "exhausted_now",
                        limitingWindowId: "model:general:7d"
                    }
                }
            ]
        }
    };
    const exhausted = exhaustedQuotaByProvider(quotaReport([weeklyClaude, modelScopedMinimax]));
    assert.deepEqual(exhausted.get("claude"), {
        scope: "all_models",
        limitingWindowId: "seven_day"
    });
    assert.deepEqual(exhausted.get("minimax"), {
        scope: "model:general",
        limitingWindowId: "model:general:7d"
    });

    const runtimeReadyMinimax = {
        ...healthyProviderRecord("minimax"),
        routingQuota: {
            models: [{ model: "minimax-m2.5", exclusion: null }]
        }
    };
    const markup = renderProvidersView(quotaReport([modelScopedMinimax]), ["minimax"], [runtimeReadyMinimax]);
    const row = rowFor(markup, "minimax");
    assert.match(row, />Quota report exhausted</u);
    assert.match(row, /Runtime reports no quota exclusion for the configured candidates/u);
    assert.doesNotMatch(row, />Ready</u);

    const minimaxFiveHourExhausted: QuotaAxiProvider = {
        ...modelScopedMinimax,
        windows: [
            { id: "model:general:5h", label: "general 5h", kind: "model", percentRemaining: 0 },
            { id: "model:general:7d", label: "general 7d", kind: "model", percentRemaining: 100 }
        ],
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "model:general",
                    status: "known",
                    boundedBy: ["model:general:5h", "model:general:7d"],
                    runway: {
                        status: "exhausted_now",
                        limitingWindowId: "model:general:5h"
                    }
                }
            ]
        }
    };
    const fiveHourMarkup = renderProvidersView(quotaReport([minimaxFiveHourExhausted]), ["minimax"], [runtimeReadyMinimax]);
    const fiveHourRow = rowFor(fiveHourMarkup, "minimax");
    assert.match(fiveHourRow, />Quota report exhausted</u);
    assert.doesNotMatch(fiveHourRow, />Ready</u);
});

test("a model-scoped provider stays usable while any of its model scopes is live", () => {
    const partlyLive: QuotaAxiProvider = {
        provider: "minimax",
        windows: [
            {
                id: "model:general:7d",
                label: "general 7d",
                kind: "model",
                percentRemaining: 0
            },
            {
                id: "model:video:7d",
                label: "video 7d",
                kind: "model",
                percentRemaining: 40
            }
        ],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "model:general",
                    status: "known",
                    boundedBy: ["model:general:7d"],
                    runway: {
                        status: "exhausted_now",
                        limitingWindowId: "model:general:7d"
                    }
                },
                {
                    scope: "model:video",
                    status: "known",
                    boundedBy: ["model:video:7d"],
                    runway: { status: "through_reset" }
                }
            ]
        }
    };
    assert.equal(exhaustedQuotaByProvider(quotaReport([partlyLive])).size, 0);
});

test("an exhausted agy quota scope changes only the route named by its known limiting window", () => {
    const markup = renderProvidersView(
        quotaReport([
            {
                provider: "agy",
                windows: [
                    { id: "gemini_weekly", label: "Gemini weekly", kind: "weekly" },
                    { id: "claude_gpt_5h", label: "Claude/GPT 5-hour", kind: "session" },
                    { id: "unclassified", label: "Unclassified", kind: "unknown" }
                ],
                state: { status: "fresh", stale: false },
                quotaSemantics: {
                    status: "partial",
                    effectiveAvailability: [
                        {
                            scope: "gemini",
                            status: "known",
                            boundedBy: ["gemini_weekly"],
                            runway: {
                                status: "exhausted_now",
                                limitingWindowId: "gemini_weekly"
                            }
                        },
                        {
                            scope: "claude_gpt",
                            status: "known",
                            boundedBy: ["claude_gpt_5h"],
                            runway: { status: "through_reset" }
                        },
                        {
                            scope: "unknown_scope",
                            status: "known",
                            boundedBy: ["unclassified"],
                            runway: {
                                status: "exhausted_now",
                                limitingWindowId: "unclassified"
                            }
                        }
                    ]
                }
            }
        ]),
        [...ANTIGRAVITY_ROW_IDS],
        ANTIGRAVITY_ROW_IDS.map(healthyProviderRecord)
    );

    assert.match(rowFor(markup, "antigravity-gemini"), /data-status="not-observed"/u);
    assert.match(rowFor(markup, "antigravity-gemini"), />Quota report exhausted</u);
    assert.match(rowFor(markup, "antigravity-claude-gpt"), /data-status="ready"/u);
    assert.doesNotMatch(rowFor(markup, "antigravity-claude-gpt"), /Quota exhausted/u);
});

/**
The table row whose provider-id link is `id`.
*/
function rowFor(markup: string, id: string): string {
    const rows = markup.match(/<tr[\s\S]*?<\/tr>/gu) ?? [];
    const row = rows.find((candidate) => candidate.includes(`>${id}<`));
    assert.ok(row, `no row for provider ${id}`);
    return row;
}

function quotaStateFor(row: string, id: string): string {
    const marker = `data-provider-quota-state="${id}"`;
    const start = row.indexOf(marker);
    assert.notEqual(start, -1, `no quota state for ${id}`);
    return row.slice(start, row.indexOf("</td>", start));
}

function quotaBlockFor(row: string, id: string): string {
    const marker = `data-provider-quota="${id}"`;
    const start = row.indexOf(marker);
    assert.notEqual(start, -1, `no quota block for ${id}`);
    const cellEnd = row.indexOf("</td>", start);
    assert.notEqual(cellEnd, -1, `unterminated quota cell for ${id}`);
    return row.slice(start, cellEnd);
}

function progressBarsIn(markup: string): string[] {
    return markup.match(/role="progressbar"[\s\S]*?<\/div><\/div>/gu) ?? [];
}

function futureIso(offsetMs: number): string {
    return new Date(Date.now() + offsetMs).toISOString();
}

test("provider rows show compact used-usage bars and refresh times across windows", () => {
    const markup = renderProvidersView(
        {
            generatedAt: new Date().toISOString(),
            schemaVersion: 5,
            providers: [
                {
                    provider: "claude",
                    windows: [
                        {
                            id: "five_hour",
                            label: "5-hour",
                            kind: "session",
                            percentRemaining: 72,
                            resetsAt: futureIso(2 * 60 * 60 * 1000)
                        },
                        {
                            id: "seven_day",
                            label: "7-day",
                            kind: "weekly",
                            percentRemaining: 41,
                            resetsAt: futureIso(2 * 24 * 60 * 60 * 1000)
                        }
                    ],
                    state: { status: "fresh", stale: false }
                },
                {
                    provider: "codex",
                    windows: [
                        {
                            id: "weekly",
                            label: "week",
                            kind: "weekly",
                            percentUsed: 25,
                            resetText: "Resets tomorrow"
                        }
                    ],
                    state: { status: "fresh", stale: false }
                },
                {
                    provider: "cursor",
                    windows: [],
                    state: { status: "fresh", stale: false }
                }
            ]
        },
        ["claude", "codex", "cursor"]
    );

    const claudeQuota = quotaBlockFor(rowFor(markup, "claude"), "claude");
    assert.equal(progressBarsIn(claudeQuota).length, 2);
    assert.match(claudeQuota, />5h 28% used</u);
    assert.match(claudeQuota, />7d 59% used</u);
    assert.equal((claudeQuota.match(/<time dateTime=/gu) ?? []).length, 2);
    assert.match(claudeQuota, /bg-accent/u);
    assert.match(claudeQuota, /text-fg-secondary/u);
    assert.doesNotMatch(claudeQuota, /bg-warning|bg-error/u);

    const codexQuota = quotaBlockFor(rowFor(markup, "codex"), "codex");
    assert.equal(progressBarsIn(codexQuota).length, 1);
    assert.match(codexQuota, />7d 25% used</u);
    assert.match(codexQuota, /title="Resets tomorrow">Resets tomorrow</u);
    assert.match(codexQuota, /bg-accent/u);

    const cursorRow = rowFor(markup, "cursor");
    assert.doesNotMatch(cursorRow, /data-provider-quota/u);
    assert.equal(progressBarsIn(cursorRow).length, 0);
});

test("a provider whose quota read was refused says so instead of showing nothing", () => {
    // Claude's quota endpoint was refusing every read, and the row it produced
    // was empty -- the same empty row a provider quota-axi has no source for
    // produces. The report carries the reason and the moment to retry it, so
    // the row says both: the usage is not missing, it could not be read.
    const markup = renderProvidersView(
        quotaReport([
            {
                provider: "claude",
                windows: [],
                state: {
                    status: "rate_limited",
                    stale: false,
                    error: "Claude quota endpoint rate limited",
                    retryAfter: futureIso(58 * 60 * 1000)
                }
            }
        ]),
        ["claude"]
    );

    const row = rowFor(markup, "claude");
    assert.match(row, /data-provider-quota-state="claude"/u);
    assert.match(row, />Quota rate limited</u);
    assert.equal((row.match(/<time dateTime=/gu) ?? []).length, 1);
    assert.match(row, /Claude quota endpoint rate limited/u);
    assert.equal(progressBarsIn(row).length, 0);
});

test("a stale quota reading says when it was taken, and a state with no moment shows no empty time", () => {
    const refreshedAt = "2026-12-10T18:00:00.000Z";
    const markup = renderProvidersView(
        quotaReport([
            { provider: "claude", windows: [], state: { status: "stale", stale: true, refreshedAt } },
            { provider: "codex", windows: [], state: { status: "unavailable", stale: false } }
        ]),
        ["claude", "codex"]
    );

    const stale = quotaStateFor(rowFor(markup, "claude"), "claude");
    assert.match(stale, />Quota stale</u);
    assert.match(stale, new RegExp(`<time dateTime="${refreshedAt}"`, "u"));
    assert.doesNotMatch(stale, /data-not-observed/u);

    const unavailable = quotaStateFor(rowFor(markup, "codex"), "codex");
    assert.match(unavailable, />Quota unavailable</u);
    assert.doesNotMatch(unavailable, /<time dateTime=/u);
    assert.doesNotMatch(unavailable, /data-not-observed/u);
});

test("a quota read state never becomes a quota verdict", () => {
    // The read state says what is missing from the usage cell. It is not a
    // statement about the provider: the row's Status verdict still comes from
    // health, credentials and the exhaustion scopes alone.
    const markup = renderProvidersView(
        quotaReport([
            {
                provider: "claude",
                windows: [],
                state: {
                    status: "rate_limited",
                    stale: false,
                    error: "Claude quota endpoint rate limited"
                }
            }
        ]),
        ["claude"],
        [healthyProviderRecord("claude")]
    );

    const row = rowFor(markup, "claude");
    assert.match(row, />Quota rate limited</u);
    assert.doesNotMatch(row, />Quota exhausted</u);
    assert.doesNotMatch(row, /data-status="unavailable"/u);
    assert.match(row, /data-status="ready"/u);
});

test("the shared Antigravity quota source reports its read state on each of its rows", () => {
    const markup = renderProvidersView(
        quotaReport([
            {
                provider: "agy",
                windows: [],
                state: { status: "rate_limited", stale: false }
            }
        ]),
        [...ANTIGRAVITY_ROW_IDS]
    );

    for (const id of ANTIGRAVITY_ROW_IDS) {
        const row = rowFor(markup, id);
        assert.match(row, new RegExp(`data-provider-quota-state="${id}"`, "u"));
        assert.match(row, />Quota rate limited</u);
    }
});

test("usage bars use blue when available, yellow over 95% used, and red at 100% used", () => {
    const markup = renderProvidersView(
        {
            generatedAt: new Date().toISOString(),
            schemaVersion: 5,
            providers: [
                {
                    provider: "claude",
                    windows: [
                        {
                            id: "five_hour",
                            label: "5-hour",
                            kind: "session",
                            percentRemaining: 5,
                            resetsAt: futureIso(45 * 60 * 1000)
                        }
                    ],
                    state: { status: "fresh", stale: false }
                },
                {
                    provider: "codex",
                    windows: [
                        {
                            id: "weekly",
                            label: "Weekly",
                            kind: "weekly",
                            percentRemaining: 4,
                            resetsAt: futureIso(90 * 60 * 1000)
                        }
                    ],
                    state: { status: "fresh", stale: false }
                },
                {
                    provider: "minimax",
                    windows: [
                        {
                            id: "model:general:5h",
                            label: "general 5h",
                            kind: "model",
                            percentUsed: 97.5,
                            resetsAt: futureIso(150 * 60 * 1000)
                        },
                        {
                            id: "model:general:7d",
                            label: "general 7d",
                            kind: "model",
                            percentUsed: 120,
                            resetsAt: futureIso(-1000)
                        }
                    ],
                    state: { status: "fresh", stale: false }
                },
                {
                    provider: "copilot",
                    windows: [
                        {
                            id: "premium_interactions",
                            label: "premium interactions",
                            kind: "monthly",
                            percentRemaining: 0,
                            resetsAt: futureIso(5 * 60 * 1000)
                        }
                    ],
                    state: { status: "fresh", stale: false }
                }
            ]
        },
        ["claude", "codex", "minimax", "copilot"]
    );

    // 95% used (5% remaining) is still available -> blue
    const claudeQuota = quotaBlockFor(rowFor(markup, "claude"), "claude");
    assert.match(claudeQuota, />5h 95% used</u);
    assert.equal((claudeQuota.match(/<time dateTime=/gu) ?? []).length, 1);
    assert.match(claudeQuota, /bg-accent/u);
    assert.match(claudeQuota, /text-fg-secondary/u);
    assert.match(claudeQuota, /aria-valuenow="95"/u);
    assert.match(claudeQuota, /style="width:95%"/u);
    assert.doesNotMatch(claudeQuota, /bg-warning|bg-error/u);

    // 96% used (4% remaining) is over 95% used -> yellow
    const codexQuota = quotaBlockFor(rowFor(markup, "codex"), "codex");
    assert.match(codexQuota, />7d 96% used</u);
    assert.equal((codexQuota.match(/<time dateTime=/gu) ?? []).length, 1);
    assert.match(codexQuota, /bg-warning/u);
    assert.match(codexQuota, /text-warning/u);
    assert.match(codexQuota, /aria-valuenow="96"/u);
    assert.match(codexQuota, /style="width:96%"/u);
    assert.doesNotMatch(codexQuota, /bg-accent|bg-error/u);

    // Mixed warning (>95% via percentUsed fallback) + exhausted (100%+ clamped)
    const minimaxQuota = quotaBlockFor(rowFor(markup, "minimax"), "minimax");
    assert.match(minimaxQuota, />5h 98% used</u);
    assert.equal((minimaxQuota.match(/<time dateTime=/gu) ?? []).length, 2);
    assert.match(minimaxQuota, />7d 100% used</u);
    assert.match(minimaxQuota, /bg-warning/u);
    assert.match(minimaxQuota, /text-warning/u);
    assert.match(minimaxQuota, /bg-error/u);
    assert.match(minimaxQuota, /text-error/u);
    assert.match(minimaxQuota, /style="width:100%"/u);

    // 100% used (0% remaining) -> red bar at full width so exhaustion is visible
    const copilotQuota = quotaBlockFor(rowFor(markup, "copilot"), "copilot");
    assert.match(copilotQuota, />premium interactions 100% used</u);
    assert.equal((copilotQuota.match(/<time dateTime=/gu) ?? []).length, 1);
    assert.match(copilotQuota, /bg-error/u);
    assert.match(copilotQuota, /text-error/u);
    assert.match(copilotQuota, /aria-valuenow="100"/u);
    assert.match(copilotQuota, /style="width:100%"/u);
});

test("Copilot premium interactions bar reflects used rather than remaining quota", () => {
    const markup = renderProvidersView(
        {
            generatedAt: new Date().toISOString(),
            schemaVersion: 5,
            providers: [
                {
                    provider: "copilot",
                    windows: [
                        {
                            id: "premium_interactions",
                            label: "premium interactions",
                            kind: "monthly",
                            percentRemaining: 1
                        }
                    ],
                    state: { status: "fresh", stale: false }
                }
            ]
        },
        ["copilot"]
    );
    const quota = quotaBlockFor(rowFor(markup, "copilot"), "copilot");
    assert.match(quota, />premium interactions 99% used</u);
    assert.match(quota, /aria-label="copilot premium interactions used quota"/u);
    assert.match(quota, /aria-valuenow="99"/u);
    assert.match(quota, /aria-valuetext="99% used, 1% remaining"/u);
    assert.match(quota, /style="width:99%"/u);
    assert.match(quota, /bg-warning/u);
    assert.match(quota, /text-warning/u);
    assert.doesNotMatch(quota, /bg-error/u);
});

test("fractional remaining quota above zero does not round up to 100% used", () => {
    const markup = renderProvidersView(
        quotaReport([
            {
                provider: "codex",
                windows: [
                    {
                        id: "weekly",
                        label: "Weekly",
                        kind: "weekly",
                        percentRemaining: 0.4
                    }
                ],
                state: { status: "fresh", stale: false },
                quotaSemantics: {
                    status: "known",
                    effectiveAvailability: [
                        {
                            scope: "all_models",
                            status: "known",
                            boundedBy: ["weekly"],
                            runway: { status: "through_reset" }
                        }
                    ]
                }
            }
        ]),
        ["codex"],
        [healthyProviderRecord("codex")]
    );
    const row = rowFor(markup, "codex");
    assert.match(row, /data-status="ready"/u);
    assert.match(row, />7d 99% used</u);
    assert.match(row, /aria-valuetext="99% used, 1% remaining"/u);
    assert.doesNotMatch(row, /100% used/u);
});

test("agy quota windows map only to their matching Antigravity route rows", () => {
    const markup = renderProvidersView(
        {
            generatedAt: new Date().toISOString(),
            schemaVersion: 5,
            providers: [
                {
                    provider: "agy",
                    windows: [
                        {
                            id: "gemini_5h",
                            label: "Gemini 5-hour",
                            kind: "session",
                            percentRemaining: 96,
                            resetsAt: futureIso(3 * 60 * 60 * 1000)
                        },
                        {
                            id: "gemini_weekly",
                            label: "Gemini weekly",
                            kind: "weekly",
                            percentRemaining: 98,
                            resetsAt: futureIso(6 * 24 * 60 * 60 * 1000)
                        },
                        {
                            id: "claude_gpt_5h",
                            label: "Claude/GPT 5-hour",
                            kind: "session",
                            percentRemaining: 3,
                            resetsAt: futureIso(2 * 60 * 60 * 1000)
                        },
                        {
                            id: "claude_gpt_weekly",
                            label: "Claude/GPT weekly",
                            kind: "weekly",
                            percentRemaining: 0,
                            resetsAt: futureIso(4 * 24 * 60 * 60 * 1000)
                        },
                        {
                            id: "model:gemini-pro:5h",
                            label: "Gemini Pro 5-hour",
                            kind: "model",
                            percentRemaining: 90
                        },
                        {
                            id: "model:claude-opus:weekly",
                            label: "Claude Opus weekly share",
                            kind: "model",
                            shareOf: "claude_gpt_weekly",
                            percentUsed: 60
                        },
                        {
                            id: "gemini_unmeasured",
                            label: "Gemini unmeasured",
                            kind: "unknown"
                        }
                    ],
                    // quota-axi interprets the shared service as two quota scopes and
                    // names the windows that bound each one, so the route a window
                    // belongs to is read from the report rather than from its id.
                    quotaSemantics: {
                        status: "partial",
                        effectiveAvailability: [
                            {
                                scope: "gemini",
                                status: "known",
                                boundedBy: ["gemini_5h", "gemini_weekly"]
                            },
                            {
                                scope: "claude_gpt",
                                status: "known",
                                boundedBy: ["claude_gpt_5h", "claude_gpt_weekly"]
                            }
                        ],
                        unresolvedWindowIds: ["model:gemini-pro:5h", "model:claude-opus:weekly", "gemini_unmeasured"]
                    },
                    state: { status: "fresh", stale: false }
                }
            ]
        },
        [...ANTIGRAVITY_ROW_IDS]
    );

    const geminiQuota = quotaBlockFor(rowFor(markup, "antigravity-gemini"), "antigravity-gemini");
    assert.equal(progressBarsIn(geminiQuota).length, 2);
    assert.match(geminiQuota, />5h 4% used</u);
    assert.match(geminiQuota, />7d 2% used</u);
    assert.doesNotMatch(geminiQuota, /\b3%|\b0%|90%|60%|unmeasured/u);

    const claudeGptQuota = quotaBlockFor(rowFor(markup, "antigravity-claude-gpt"), "antigravity-claude-gpt");
    assert.equal(progressBarsIn(claudeGptQuota).length, 2);
    assert.match(claudeGptQuota, />5h 97% used</u);
    assert.match(claudeGptQuota, />7d 100% used</u);
    assert.match(claudeGptQuota, /bg-warning/u);
    assert.match(claudeGptQuota, /bg-error/u);
    assert.doesNotMatch(claudeGptQuota, /96%|98%|60%/u);
});

test("provider rows omit verbose quota debug metadata and raw ISO timestamps", () => {
    const resetsAt = futureIso(3 * 60 * 60 * 1000);
    const markup = renderProvidersView(
        {
            generatedAt: new Date().toISOString(),
            schemaVersion: 5,
            providers: [
                {
                    provider: "agy",
                    windows: [
                        {
                            id: "gemini_5h",
                            label: "Gemini 5-hour",
                            kind: "session",
                            percentRemaining: 80,
                            resetsAt,
                            pace: {
                                status: "ahead",
                                reservePercentPoints: -10,
                                burnMultiple: 1.5
                            }
                        },
                        {
                            id: "claude_gpt_5h",
                            label: "Claude/GPT 5-hour",
                            kind: "session",
                            percentRemaining: 80,
                            resetsAt
                        }
                    ],
                    // The shared service is read as two quota scopes, each bound to
                    // its own windows, so every route row shows that scope's usage.
                    quotaSemantics: {
                        status: "unknown",
                        effectiveAvailability: [
                            {
                                scope: "gemini",
                                status: "unknown",
                                boundedBy: ["gemini_5h"]
                            },
                            {
                                scope: "claude_gpt",
                                status: "unknown",
                                boundedBy: ["claude_gpt_5h"]
                            }
                        ]
                    },
                    state: {
                        status: "stale",
                        stale: true,
                        refreshedAt: "2026-11-13T11:00:00.000Z"
                    }
                }
            ]
        },
        [...ANTIGRAVITY_ROW_IDS, "codex"]
    );

    for (const id of ANTIGRAVITY_ROW_IDS) {
        const quota = quotaBlockFor(rowFor(markup, id), id);
        assert.equal(progressBarsIn(quota).length, 1);
        assert.match(quota, />5h 20% used</u);
        // One time for the window's reset, one for when the stale reading was taken.
        assert.equal((quota.match(/<time dateTime=/gu) ?? []).length, 2);
        assert.doesNotMatch(quota, /data-not-observed/u);
    }

    assert.doesNotMatch(
        markup,
        /Quota:|Quota semantics|Status: stale|Stale:|Refreshed:|Pace:|Used: Not reported|No windows reported|Quota report|quota-axi-overview|JSON\.stringify/u
    );
    // Visible DOM text never contains raw wire ISO strings.
    const visibleText = markup.replaceAll(/title="[^"]*"/gu, "").replaceAll(/<[^>]+>/gu, " ");
    assert.doesNotMatch(visibleText, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u, "raw ISO timestamp must not appear in visible quota text");
    assert.doesNotMatch(rowFor(markup, "codex"), /Not reported/u);
});

test("fetchProviders passes the quota-axi report through without reshaping it", async () => {
    const quotaAxi: NonNullable<ControlApiProvidersResponse["quotaAxi"]> = {
        generatedAt: "2026-11-13T12:00:00.000Z",
        schemaVersion: 5,
        providers: [
            {
                provider: "agy",
                windows: [{ id: "unknown", label: "Unknown", kind: "unknown" }],
                quotaSemantics: {
                    status: "unknown",
                    effectiveAvailability: [{ scope: "account", status: "unknown", boundedBy: [] }]
                },
                state: { status: "stale", stale: true }
            }
        ]
    };
    const response: ControlApiProvidersResponse = {
        schema: "autodev-control-providers-v5",
        orchestratorTier: "orchestrator",
        tiers: [],
        providers: [],
        quotaAxi
    };

    const result = await fetchProviders(
        { baseUrl: "http://control-api.test", serviceToken: "test-token" },
        { fetchImpl: async () => Response.json({ ok: true, data: response }) }
    );

    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.deepEqual(result.data.quotaAxi, quotaAxi);
});

test("ProviderDetailView distinguishes a report-only quota exhaustion from observed health", () => {
    const provider = healthyProviderRecord("claude");
    const report = quotaReport([exhaustedQuotaProvider()]);
    const quotaExhaustion = providerQuotaView(report).exhaustion.get(provider.id);
    assert.ok(quotaExhaustion !== undefined);

    const exhaustedMarkup = renderToStaticMarkup(
        React.createElement(ProviderDetailView, {
            provider,
            tiers: [],
            orchestratorTier: "orchestrator",
            models: null,
            modelDiscovery: emptyDiscovery,
            usagePanel: React.createElement("div"),
            quotaExhaustion
        })
    );
    assert.match(exhaustedMarkup, />Quota report exhausted</);
    assert.doesNotMatch(exhaustedMarkup, />Ready</);
    assert.match(exhaustedMarkup, /data-provider-check-form="claude"/);
    assert.match(exhaustedMarkup, /name="returnTo" value="\/providers\/claude"/);

    const readyMarkup = renderToStaticMarkup(
        React.createElement(ProviderDetailView, {
            provider,
            tiers: [],
            orchestratorTier: "orchestrator",
            models: null,
            modelDiscovery: emptyDiscovery,
            usagePanel: React.createElement("div")
        })
    );
    assert.match(readyMarkup, />Ready</);
    assert.doesNotMatch(readyMarkup, />Quota exhausted</);
    assert.match(readyMarkup, /data-provider-check-form="claude"/);
    assert.match(readyMarkup, /name="returnTo" value="\/providers\/claude"/);
});

test("only explicit Runtime routing exclusions establish quota-blocked managed allocation", () => {
    const provider = healthyProviderRecord("claude");
    const blocked = {
        ...provider,
        routingQuota: {
            models: [
                {
                    model: "claude-opus-4-7",
                    exclusion: {
                        source: "quota-axi" as const,
                        scope: "all_models",
                        limitingWindowId: "seven_day",
                        resetsAt: futureIso(60 * 60 * 1000)
                    }
                }
            ]
        }
    };
    const blockedRow = rowFor(renderProvidersView(null, ["claude"], [blocked]), "claude");
    assert.match(blockedRow, />Quota exhausted</u);
    assert.doesNotMatch(blockedRow, />Ready</u);

    const report = quotaReport([exhaustedQuotaProvider()]);
    const authoritativeReportRow = rowFor(renderProvidersView(report, ["claude"], [blocked]), "claude");
    assert.match(authoritativeReportRow, />Quota exhausted</u);
    assert.match(authoritativeReportRow, /limiting window: seven_day/u);
    assert.doesNotMatch(authoritativeReportRow, />Quota report exhausted<|>Ready</u);

    const allowed = {
        ...provider,
        routingQuota: { models: [{ model: "claude-opus-4-7", exclusion: null }] }
    };
    const exhaustedProvider = exhaustedQuotaProvider();
    const allowedRow = rowFor(renderProvidersView(null, ["claude"], [allowed]), "claude");
    assert.match(allowedRow, />Ready</u);
    assert.doesNotMatch(allowedRow, />Quota exhausted</u);

    const exhaustedReportRow = rowFor(renderProvidersView(quotaReport([exhaustedProvider]), ["claude"], [allowed]), "claude");
    assert.match(exhaustedReportRow, />Quota report exhausted</u);
    assert.match(exhaustedReportRow, /Runtime reports no quota exclusion for the configured candidates/u);
    assert.doesNotMatch(exhaustedReportRow, />Ready</u);
});

test("reported Codex exhaustion remains visible without claiming an unverified allocation block", () => {
    const codex = healthyProviderRecord("codex");
    const report = quotaReport([exhaustedQuotaProvider({ provider: "codex" })]);
    const missing = rowFor(renderProvidersView(report, ["codex"], [codex]), "codex");
    assert.match(missing, />Quota report exhausted</u);
    assert.match(missing, /Runtime allocation quota exclusion was not observed/u);
    assert.doesNotMatch(missing, />Ready<|>Quota exhausted</u);
    const noExclusion = { ...codex, routingQuota: { models: [{ model: "gpt-6-luna", exclusion: null }] } };
    const explicit = rowFor(renderProvidersView(report, ["codex"], [noExclusion]), "codex");
    assert.match(explicit, />Quota report exhausted</u);
    assert.match(explicit, /Runtime reports no quota exclusion for the configured candidates/u);
    assert.doesNotMatch(explicit, />Ready<|>Quota exhausted</u);
    assert.match(explicit, /limiting window: five_hour/u);
    const noHealth = { ...noExclusion, health: null };
    const noReportOrHealth = rowFor(renderProvidersView(null, ["codex"], [noHealth]), "codex");
    assert.match(noReportOrHealth, /data-status="not-observed"/u);
    assert.doesNotMatch(noReportOrHealth, />Ready</u);
    const mixed = {
        ...codex,
        routingQuota: {
            models: [
                { model: "gpt-6-luna", exclusion: null },
                {
                    model: "gpt-6-luna-mini",
                    exclusion: { source: "quota-axi" as const, scope: "model:gpt-6-luna-mini", limitingWindowId: "five_hour", resetsAt: null }
                }
            ]
        }
    };
    const partial = rowFor(renderProvidersView(report, ["codex"], [mixed]), "codex");
    assert.match(partial, /Runtime reports quota exclusions for only some configured candidates/u);
    assert.match(partial, />Quota report exhausted</u);
});

test("a prior request quota cooldown stays distinct from fresh available Antigravity usage", () => {
    const reset = "2026-12-28T03:25:44.932Z";
    const fresh = "2026-12-27T03:34:03.000Z";
    const agy: QuotaAxiProvider = {
        provider: "agy",
        accountKeys: ["default"],
        windows: [
            { id: "gemini_5h", label: "Gemini 5h", kind: "session", percentRemaining: 100 },
            { id: "gemini_weekly", label: "Gemini 7d", kind: "weekly", percentRemaining: 100, resetsAt: reset },
            { id: "claude_gpt_weekly", label: "Claude/GPT 7d", kind: "weekly", percentRemaining: 0 }
        ],
        state: { status: "fresh", stale: false, refreshedAt: fresh },
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope: "gemini",
                    status: "known",
                    effectivePercentRemaining: 100,
                    boundedBy: ["gemini_5h", "gemini_weekly"],
                    runway: { status: "through_reset" }
                },
                {
                    scope: "claude_gpt",
                    status: "known",
                    effectivePercentRemaining: 0,
                    boundedBy: ["claude_gpt_weekly"],
                    runway: { status: "exhausted_now", limitingWindowId: "claude_gpt_weekly" }
                }
            ]
        }
    };
    const gemini = healthyProviderRecord("antigravity-gemini");
    const blocked: ControlApiProviderRecord = {
        ...gemini,
        health: {
            ...gemini.health!,
            cooldown: { kind: "hard", failureClass: "quota_exhausted", until: reset, resetsAt: reset, lastResortEligible: false },
            lastFailure: { at: "2026-12-22T07:13:24.941Z", failureClass: "quota_exhausted", status: null, model: "hydrogen-medium" },
            lastCheck: { at: "2026-12-27T03:29:59.000Z", ok: true, failureClass: null, detail: "Provider answered and listed models." }
        },
        routingQuota: {
            models: ["gemini-high", "gemini-medium", "neon"].map((model) => ({ model, exclusion: null }))
        }
    };
    const report = quotaReport([agy], fresh);
    const markup = renderProvidersView(report, ANTIGRAVITY_ROW_IDS, [blocked, healthyProviderRecord("antigravity-claude-gpt")]);
    const geminiRow = rowFor(markup, "antigravity-gemini");
    assert.match(geminiRow, />Quota cooldown</u);
    assert.match(geminiRow, /holding this route until 2026-12-28T03:25:44.932Z/u);
    assert.match(geminiRow, /Latest recorded quota failure: 2026-12-22T07:13:24.941Z/u);
    assert.match(geminiRow, /current allocation snapshot reports no quota exclusion for the configured models/u);
    assert.match(geminiRow, /account or profile recovered/u);
    assert.doesNotMatch(geminiRow, />Quota exhausted<|>Ready</u);
    const claudeRow = rowFor(markup, "antigravity-claude-gpt");
    assert.match(claudeRow, />Quota report exhausted</u);
    assert.doesNotMatch(claudeRow, />Quota cooldown</u);
});

test("provider detail visibly distinguishes a retained quota hold from absent exclusion evidence", () => {
    const ready = healthyProviderRecord("antigravity-gemini");
    const blocked: ControlApiProviderRecord = {
        ...ready,
        health: {
            ...ready.health!,
            cooldown: { kind: "hard", failureClass: "quota_exhausted", until: "2026-12-28T03:25:44.932Z", resetsAt: null, lastResortEligible: false }
        },
        routingQuota: { models: [{ model: "gemini-high", exclusion: null }] }
    };
    const detail = (provider: ControlApiProviderRecord) =>
        renderToStaticMarkup(
            React.createElement(ProviderDetailView, {
                provider,
                tiers: [],
                orchestratorTier: "orchestrator",
                models: [],
                modelDiscovery: emptyDiscovery,
                usagePanel: null,
                observedProjectCatalog: EMPTY_OBSERVED_PROJECT_CATALOG
            })
        );
    const explanation = (markup: string) => /<p[^>]*data-quota-cooldown-explanation="true"[^>]*>([^<]+)<\/p>/u.exec(markup)?.[1];
    const held = explanation(detail(blocked));
    assert.ok(held, "the explanation must be visible text, not only a tooltip");
    assert.match(held, /holding this route until 2026-12-28T03:25:44.932Z/u);
    assert.match(held, /not evidence of available quota/u);
    assert.match(held, /account or profile recovered/u);
    const unobserved = explanation(detail({ ...ready, health: blocked.health }));
    assert.ok(unobserved);
    assert.doesNotMatch(unobserved, /reports no quota exclusion/u);
    assert.equal(explanation(detail(ready)), undefined);
});
