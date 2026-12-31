import assert from "node:assert/strict";
import test from "node:test";

import type { ControlApiProviderRecord } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ProviderEnablementControl } from "../src/features/providers/ProviderEnablementControl.ts";
import { ProviderLimitsControls } from "../src/features/providers/ProviderLimitsControls.ts";

function createMockProvider(overrides?: Partial<ControlApiProviderRecord>): ControlApiProviderRecord {
    return {
        id: "anthropic",
        links: { usage: null, documentation: null },
        disabled: false,
        agentLimits: { perSession: 4, acrossSessions: 12 },
        occupiedAgentSlots: 0,
        agentModels: [],
        route: {
            baseUrl: "http://127.0.0.1:4000/v1",
            healthUrl: "http://127.0.0.1:4000/health"
        },
        credential: { envKey: "ANTHROPIC_API_KEY", configured: true },
        roles: {
            orchestrator: {
                priority: 1,
                model: "claude-opus-5-5",
                mutable: true,
                convergence: {
                    convergence: "converged",
                    desiredGeneration: "orchestrator:1/claude-opus-5-5",
                    observedGeneration: "orchestrator:1/claude-opus-5-5",
                    lastApplyAt: "2026-10-07T00:00:00.000Z",
                    lastObservationAt: "2026-10-07T00:00:00.000Z",
                    lastError: null,
                    explanation: "Converged."
                }
            },
            subagent: {
                priority: 2,
                model: "claude-3-5-haiku",
                mutable: true,
                convergence: {
                    convergence: "converged",
                    desiredGeneration: "subagent:2/claude-3-5-haiku",
                    observedGeneration: "subagent:2/claude-3-5-haiku",
                    lastApplyAt: "2026-10-07T00:00:00.000Z",
                    lastObservationAt: "2026-10-07T00:00:00.000Z",
                    lastError: null,
                    explanation: "Converged."
                }
            }
        },
        models: [
            {
                tier: "default",
                model: "claude-3-5-sonnet"
            }
        ],
        priorities: [
            {
                tier: "default",
                group: 1
            }
        ],
        orchestratorReasoningEffort: null,
        health: null,
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "provider:anthropic",
                observedGeneration: "provider:anthropic",
                lastApplyAt: "2026-10-07T00:00:00.000Z",
                lastObservationAt: "2026-10-07T00:00:00.000Z",
                lastError: null,
                explanation: "Converged."
            },
            history: []
        },
        ...overrides
    };
}

function buttonWith(markup: string, attribute: string): string {
    const button = markup.match(/<button\b[^>]*>/gu)?.find((tag) => tag.includes(attribute));
    assert.ok(button, `no button with ${attribute}`);
    return button;
}

test("ProviderLimitsControls renders steppers with truthful labels, step values, and display", () => {
    const provider = createMockProvider({
        agentLimits: { perSession: 5, acrossSessions: 20 }
    });
    const markup = renderToStaticMarkup(
        React.createElement(ProviderLimitsControls, {
            provider,
            returnTo: "/providers"
        })
    );

    // Axis labels
    assert.match(markup, /Per session/u);
    assert.match(markup, /Across sessions/u);

    // Stepper container & data attributes
    assert.match(markup, /data-limit-stepper="anthropic-perSession"/u);
    assert.match(markup, /data-limit-stepper="anthropic-acrossSessions"/u);

    // Values rendered
    assert.match(markup, /data-limit-value="anthropic-perSession"[^>]*>5<\/span>/u);
    assert.match(markup, /data-limit-value="anthropic-acrossSessions"[^>]*>20<\/span>/u);

    // Step buttons: decrement & increment values
    // perSession: 5 -> decrement 4, increment 6
    assert.match(markup, /<button\b(?=[^>]*name="setPerSession")(?=[^>]*value="4")[^>]*data-step="anthropic-perSession-minus"/u);
    assert.match(markup, /<button\b(?=[^>]*name="setPerSession")(?=[^>]*value="6")[^>]*data-step="anthropic-perSession-plus"/u);

    // acrossSessions: 20 -> decrement 19, increment 21
    assert.match(markup, /<button\b(?=[^>]*name="setAcrossSessions")(?=[^>]*value="19")[^>]*data-step="anthropic-acrossSessions-minus"/u);
    assert.match(markup, /<button\b(?=[^>]*name="setAcrossSessions")(?=[^>]*value="21")[^>]*data-step="anthropic-acrossSessions-plus"/u);

    // Stepper buttons accessible titles and labels
    assert.match(markup, /aria-label="Decrease per session for anthropic"/u);
    assert.match(markup, /aria-label="Increase per session for anthropic"/u);
    assert.match(markup, /aria-label="Decrease across sessions for anthropic"/u);
    assert.match(markup, /aria-label="Increase across sessions for anthropic"/u);
});

test("ProviderLimitsControls renders infinity symbol and clamped step when unlimited", () => {
    const unlimitedProvider = createMockProvider({ agentLimits: null });
    const markup = renderToStaticMarkup(
        React.createElement(ProviderLimitsControls, {
            provider: unlimitedProvider,
            returnTo: "/providers"
        })
    );

    // Steppers display ∞ with title "Unlimited"
    assert.match(markup, /data-limit-value="anthropic-perSession"[^>]*aria-label="Unlimited"[^>]*>∞<\/span>/u);
    assert.match(markup, /data-limit-value="anthropic-acrossSessions"[^>]*aria-label="Unlimited"[^>]*>∞<\/span>/u);

    // Stepping an unlimited axis starts from minimum (1)
    assert.match(markup, /<button\b(?=[^>]*name="setPerSession")(?=[^>]*value="1")[^>]*data-step="anthropic-perSession-minus"/u);
    assert.match(markup, /<button\b(?=[^>]*name="setPerSession")(?=[^>]*value="2")[^>]*data-step="anthropic-perSession-plus"/u);

    // Unlimited is the limit in force, so its button is pressed and has nothing to submit.
    const unlimited = buttonWith(markup, 'data-limit-unlimited="anthropic"');
    assert.match(unlimited, /aria-pressed="true"/u);
    assert.match(unlimited, / disabled=""/u);
    assert.match(markup, /✓<\/span>/u);

    // No contradictory empty state
    assert.doesNotMatch(markup, /No limits configured/u);
    assert.doesNotMatch(markup, /data-testid="limits-unconfigured/u);
});

test("ProviderLimitsControls clamps a step to the range a provider limit may take", () => {
    const atLimits = createMockProvider({ agentLimits: { perSession: 999, acrossSessions: 1 } });
    const markup = renderToStaticMarkup(
        React.createElement(ProviderLimitsControls, {
            provider: atLimits,
            returnTo: "/providers"
        })
    );

    // The ceiling holds: there is no step up from the maximum.
    const perSessionPlus = buttonWith(markup, 'data-step="anthropic-perSession-plus"');
    assert.match(perSessionPlus, / disabled=""/u);
    assert.match(perSessionPlus, /title="Already at the maximum of 999"/u);
    assert.doesNotMatch(buttonWith(markup, 'data-step="anthropic-perSession-minus"'), / disabled=""/u);
    assert.match(markup, /<button\b(?=[^>]*name="setPerSession")(?=[^>]*value="998")[^>]*data-step="anthropic-perSession-minus"/u);

    // The floor holds: there is no step down from one. Zero is not a limit
    // here -- it would read as "no agents allowed", which is a different
    // decision from "no limit set".
    assert.match(buttonWith(markup, 'data-step="anthropic-acrossSessions-minus"'), / disabled=""/u);
    assert.match(markup, /<button\b(?=[^>]*name="setAcrossSessions")(?=[^>]*value="2")[^>]*data-step="anthropic-acrossSessions-plus"/u);
});

test("ProviderLimitsControls keeps hidden inputs synchronized with wire contract", () => {
    const provider = createMockProvider({
        agentLimits: { perSession: 8, acrossSessions: 16 }
    });
    const markup = renderToStaticMarkup(
        React.createElement(ProviderLimitsControls, {
            provider,
            returnTo: "/providers?tab=providers"
        })
    );

    assert.match(markup, /<input type="hidden" name="provider" value="anthropic"\/>/u);
    assert.match(markup, /<input type="hidden" name="returnTo" value="\/providers\?tab=providers"\/>/u);
    assert.match(markup, /<input type="hidden" name="perSession" value="8"\/>/u);
    assert.match(markup, /<input type="hidden" name="acrossSessions" value="16"\/>/u);
});

test("ProviderLimitsControls satisfies responsive layout class contracts", () => {
    const provider = createMockProvider();
    const markup = renderToStaticMarkup(
        React.createElement(ProviderLimitsControls, {
            provider,
            returnTo: "/providers"
        })
    );

    // The cell stays a single vertical stack; no equal-width action columns.
    assert.match(markup, /class="flex min-w-0 flex-col gap-2" data-provider-limits="anthropic"/u);

    // Limits retain a normal POST form while its children stack at every width.
    assert.match(
        markup,
        /<form\b[^>]*class="flex min-w-0 flex-col gap-2"[^>]*data-limit-form="anthropic"[^>]*action="\/api\/providers\/anthropic\/limits"[^>]*method="POST"/u
    );

    // Stepper labels remain above their controls at desktop and phone widths.
    assert.match(markup, /class="flex min-w-0 flex-col items-start gap-1"[^>]*data-limit-stepper="anthropic-perSession"/u);
    assert.match(markup, /data-limit-stepper="anthropic-perSession">[\s\S]*?<span class="flex shrink-0 items-center gap-1">/u);
    assert.doesNotMatch(markup, /truncate|sm:flex-row|grid-cols-2/u);

    // Stepper icon buttons have a single 24px sizing source, not conflicting padding.
    const stepperButton = markup.match(/<button\b(?=[^>]*data-step="anthropic-perSession-minus")[^>]*>/u)?.[0];
    assert.ok(stepperButton);
    assert.match(stepperButton, /h-6 w-6 p-0/u);
    assert.doesNotMatch(stepperButton, /px-3|py-1\.5/u);

    // Stepper display contract: tabular nums, 32px width, centered.
    assert.match(
        markup,
        /class="[^"]*inline-flex h-7 w-8 shrink-0 items-center justify-center text-center font-mono text-xs tabular-nums text-fg[^"]*"[^>]*data-limit-value="anthropic-perSession"/u
    );

    // The Unlimited action uses the explicit compact Button size.
    const unlimited = markup.match(/<button\b(?=[^>]*data-limit-unlimited="anthropic")[^>]*>/u)?.[0];
    assert.ok(unlimited);
    assert.match(unlimited, /px-2 py-1 text-xs font-medium/u);
    assert.match(unlimited, /inline-flex shrink-0 items-center gap-1\.5/u);
    assert.doesNotMatch(unlimited, /px-3|py-1\.5/u);
});

test("ProviderLimitsControls keeps one unlimited axis apart from the other axis's finite limit", () => {
    const provider = createMockProvider({ agentLimits: { perSession: null, acrossSessions: 5 } });
    const markup = renderToStaticMarkup(React.createElement(ProviderLimitsControls, { provider, returnTo: "/providers" }));

    assert.match(markup, /data-limit-value="anthropic-perSession"[^>]*aria-label="Unlimited"/u);
    assert.match(markup, /data-limit-value="anthropic-acrossSessions"[^>]*>5<\/span>/u);
    assert.match(markup, /name="perSession" value="unlimited"/u);
    assert.match(markup, /name="acrossSessions" value="5"/u);
    const unlimited = buttonWith(markup, 'data-limit-unlimited="anthropic"');
    assert.match(unlimited, /aria-pressed="false"/u);
    assert.doesNotMatch(unlimited, / disabled=""/u);
});

for (const [disabled, state, action] of [
    [false, "Enabled", "Disable provider anthropic, preserving"],
    [true, "Disabled", "Enable provider anthropic, restoring"]
] as const) {
    test(`ProviderEnablementControl shows ${state} and submits only the opposite state`, () => {
        const provider = createMockProvider({ disabled });
        const markup = renderToStaticMarkup(React.createElement(ProviderEnablementControl, { provider, returnTo: "/providers" }));

        assert.match(markup, new RegExp(`>${state}</button>`, "u"));
        assert.match(markup, new RegExp(`aria-label="${state}: ${action}`, "u"));
        assert.match(markup, /action="\/api\/providers\/anthropic"/u);
        assert.match(markup, new RegExp(`name="disabled" value="${String(!disabled)}"`, "u"));
        assert.equal(markup.match(/<input\b/gu)?.length, 3, "the route accepts exactly three fields");
    });
}

test("ProviderLimitsControls says how many slots are taken and free, even past the limit", () => {
    const slots = (occupiedAgentSlots: number | null, acrossSessions: number | null) => {
        const provider = createMockProvider({ occupiedAgentSlots, agentLimits: { perSession: null, acrossSessions } });
        const markup = renderToStaticMarkup(React.createElement(ProviderLimitsControls, { provider, returnTo: "/providers" }));
        return /data-agent-slots="anthropic".*?<span class="tabular-nums">([^<]*)</u.exec(markup)?.[1];
    };
    assert.equal(slots(2, 3), "2 of 3 (1 free)");
    assert.equal(slots(3, 3), "3 of 3 (none free)");
    assert.equal(slots(4, 3), "4 of 3 (none free)");
    assert.equal(slots(2, null), "2 (no limit)");
    assert.equal(slots(null, 3), "Unknown");
});
