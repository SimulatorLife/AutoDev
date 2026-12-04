import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";
import { COOLDOWNS as cooldowns } from "@simulatorlife/autodev-runtime/router/cooldown";
import { ROUTING_POLICY as routing } from "@simulatorlife/autodev-runtime/router/routing-state";

type JsonRecord = Record<string, any>;
cooldowns.setRuntime({
    isProviderEnabled: (provider, role) => routing.isProviderEnabledForRole(provider, role)
});

const contract = JSON.parse(await readFile(new URL("fixtures/contracts/cooldown-behavior.json", import.meta.url), "utf8")) as JsonRecord;

assert.equal(contract.schema, "autodev-cooldown-behavior-v2", "cooldown behavior contract must match its schema tag");
assert.equal(typeof contract.now, "number", "cooldown behavior contract must fix `now` to an epoch millisecond value");

const NOW = contract.now;
const PROVIDERS = ["claude", "antigravity-gemini", "antigravity-claude-gpt", "antigravity-argon", "minimax", "copilot", "codex"];

function cleanState() {
    for (const provider of PROVIDERS) cooldowns.clear(provider);
    routing.resetRoleAssignment("subagent");
    routing.resetRoleAssignment("orchestrator");
}

function applySetup(setup: JsonRecord[] | undefined): void {
    const steps = setup ?? [];
    for (const step of steps) {
        if (step && typeof step === "object" && typeof step.disable === "string") {
            routing.setProviderAssignment(step.disable, "subagent", {
                priority: "disabled",
                model: null
            });
            continue;
        }
        cooldowns.cooldownProvider(step.provider, {
            now: NOW,
            ...step.args
        });
    }
}

function runScenario(name: string, scenario: JsonRecord): void {
    cleanState();
    applySetup(scenario.setup);

    // Ladder scenarios pin every rung of the probe/transient escalation.
    if (scenario.expectedStreaks) {
        assert.equal(scenario.setup.length, scenario.expectedStreaks.length, `${name}: ladder setup length must match expected streak length`);
        for (let index = 0; index < scenario.setup.length; index += 1) {
            const step = scenario.setup[index];
            const expected = scenario.expectedStreaks[index];
            cleanState();
            // Replay the preceding setup steps so the per-provider streak counter
            // is at the right rung, then call cooldownProvider once with step i's
            // args and assert the return shape matches the expected streak.
            for (let index_ = 0; index_ < index; index_ += 1) {
                const inner = scenario.setup[index_];
                cooldowns.cooldownProvider(inner.provider, {
                    now: NOW,
                    ...inner.args
                });
            }
            const final = cooldowns.cooldownProvider(step.provider, {
                now: NOW,
                ...step.args
            });
            assert.equal(final.provider, step.provider, `${name}: ladder step returns the expected provider`);
            assert.equal(final.kind, expected.kind, `${name}: ladder step ${index + 1} kind`);
            assert.equal(final.streak, expected.streak, `${name}: ladder step ${index + 1} streak`);
            assert.equal(final.durationMs, expected.durationMs, `${name}: ladder step ${index + 1} durationMs`);
        }
        return;
    }

    // Last-resort scenarios drive cooldownAllowsLastResort with a hand-built entry.
    if ("entry" in scenario) {
        const at = NOW + (scenario.atDeltaMs ?? 0);
        assert.equal(cooldowns.allowsLastResort(scenario.entry, at), scenario.expected, `${name}: cooldownAllowsLastResort decision`);
        return;
    }

    // Summary scenarios pin the structured providerCooldownSummary shape.
    if ("candidates" in scenario && Array.isArray(scenario.expected)) {
        const at = NOW + (scenario.atDeltaMs ?? 0);
        assert.deepEqual(cooldowns.summary(scenario.candidates, at), scenario.expected, `${name}: providerCooldownSummary shape`);
        return;
    }

    // Retry scenarios pin the nextProviderRetryMs return value.
    if ("retryCandidates" in scenario && typeof scenario.expected === "number") {
        const at = NOW + (scenario.atDeltaMs ?? 0);
        assert.equal(
            cooldowns.nextRetryMs(scenario.retryCandidates, at),
            scenario.expected,
            `${name}: nextProviderRetryMs returns the earliest remaining ms`
        );
        return;
    }

    // Single-result scenarios: either a `cooldownProvider` return shape (kind,
    // streak, durationMs, cooldownUntilDeltaMs, resetsAt) or a summary-style
    // single-provider snapshot (state, failureClass, resetsAt, retryAfterMs).
    if ("state" in scenario.expected) {
        assert.deepEqual(
            cooldowns.summary([{ provider: "claude", model: "claude-opus-5-5" }], NOW + 1)[0],
            scenario.expected,
            `${name}: single-provider providerCooldownSummary shape`
        );
        return;
    }

    cleanState();
    const last = scenario.setup.at(-1) ?? { provider: "claude", args: {} };
    const final = cooldowns.cooldownProvider(last.provider, {
        now: NOW,
        ...last.args
    });
    assert.equal(final.kind, scenario.expected.kind, `${name}: cooldownProvider kind`);
    assert.equal(final.streak, scenario.expected.streak, `${name}: cooldownProvider streak`);
    assert.equal(final.durationMs, scenario.expected.durationMs, `${name}: cooldownProvider durationMs`);
    assert.equal(final.cooldownUntil, NOW + scenario.expected.cooldownUntilDeltaMs, `${name}: cooldownProvider cooldownUntil`);
    assert.equal(final.resetsAt, scenario.expected.resetsAt, `${name}: cooldownProvider resetsAt`);
}

describe("cooldown behavior", () => {
    test("contract constants match the live cooldown ceilings", () => {
        assert.equal(contract.constants.providerCooldownMs, 30_000);
        assert.equal(contract.constants.providerCooldownMaxMs, 600_000);
        assert.equal(contract.constants.hardCooldownMs, 900_000);
        assert.equal(contract.constants.hardCooldownMaxMs, 21_600_000);
        assert.equal(contract.constants.probeCooldownMs, 5000);
        assert.equal(contract.constants.probeCooldownMaxMs, 30_000);
    });

    for (const [name, scenario] of Object.entries(contract.scenarios as JsonRecord) as Array<[string, JsonRecord]>) {
        test(`${name}`, () => {
            try {
                runScenario(name, scenario);
            } finally {
                cleanState();
            }
        });
    }

    test("cooldownProvider return shape covers config/probe/transient/hard", () => {
        try {
            cleanState();
            const config = cooldowns.cooldownProvider("claude", {
                now: NOW,
                failureClass: "authentication"
            });
            assert.deepEqual(
                Object.keys(config).sort(compareStrings),
                ["cooldownUntil", "durationMs", "kind", "provider", "resetsAt", "streak"].sort(compareStrings)
            );
            assert.equal(config.provider, "claude");
            assert.equal(config.kind, "config");
            assert.equal(config.streak, 0);
            assert.equal(config.durationMs, contract.constants.providerCooldownMs);
            assert.equal(config.cooldownUntil, NOW + config.durationMs);
            assert.equal(config.resetsAt, null);

            cleanState();
            const probe = cooldowns.cooldownProvider("antigravity-gemini", {
                now: NOW,
                failureClass: "probe_unavailable"
            });
            assert.equal(probe.kind, "probe");
            assert.equal(probe.streak, 1);
            assert.equal(probe.durationMs, contract.constants.probeCooldownMs);
            assert.equal(probe.cooldownUntil, NOW + probe.durationMs);
            assert.equal(probe.resetsAt, null);

            cleanState();
            const trans = cooldowns.cooldownProvider("claude", { now: NOW });
            assert.equal(trans.kind, "transient");
            assert.equal(trans.streak, 1);
            assert.equal(trans.durationMs, contract.constants.providerCooldownMs);
            assert.equal(trans.cooldownUntil, NOW + trans.durationMs);
            assert.equal(trans.resetsAt, null);

            cleanState();
            const reset = new Date(NOW + 3_600_000).toISOString();
            const hard = cooldowns.cooldownProvider("claude", {
                now: NOW,
                failureClass: "quota_exhausted",
                resetsAt: reset,
                structured: true
            });
            assert.equal(hard.kind, "hard");
            assert.equal(hard.streak, 0);
            assert.equal(hard.durationMs, 3_600_000);
            assert.equal(hard.cooldownUntil, NOW + 3_600_000);
            assert.equal(hard.resetsAt, reset);
        } finally {
            cleanState();
        }
    });

    test("clearProviderCooldown wipes both cooldowns and the failure/probe streaks", () => {
        try {
            cooldowns.cooldownProvider("claude", {
                now: NOW,
                failureClass: "probe_unavailable"
            });
            cooldowns.cooldownProvider("claude", { now: NOW });
            cooldowns.clear("claude");
            assert.deepEqual(cooldowns.summary([{ provider: "claude", model: "claude-opus-5-5" }], NOW + 1), [
                {
                    provider: "claude",
                    model: "claude-opus-5-5",
                    state: "available",
                    failureClass: null,
                    resetsAt: null,
                    retryAfterMs: 0,
                    detail: null
                }
            ]);
            const fresh = cooldowns.cooldownProvider("claude", { now: NOW });
            assert.equal(fresh.kind, "transient");
            assert.equal(fresh.streak, 1);
            assert.equal(fresh.durationMs, contract.constants.providerCooldownMs);
        } finally {
            cleanState();
        }
    });

    test("every fixture scenario stays within the contract ceilings", () => {
        for (const [name, scenario] of Object.entries(contract.scenarios as JsonRecord) as Array<[string, JsonRecord]>) {
            try {
                cleanState();
                applySetup(scenario.setup);
                if (scenario.expectedStreaks) continue;
                if ("candidates" in scenario && Array.isArray(scenario.expected)) {
                    const rows = cooldowns.summary(scenario.candidates, NOW + (scenario.atDeltaMs ?? 0));
                    for (const row of rows) {
                        assert.ok(
                            ["available", "config", "probe", "transient", "hard", "disabled"].includes(row.state),
                            `${name}: state must be a known cooldown kind`
                        );
                        assert.equal(typeof row.provider, "string");
                        assert.equal(typeof row.retryAfterMs, "number");
                    }
                    continue;
                }
                if ("entry" in scenario) continue;
                const last = scenario.setup.at(-1);
                if (!last) continue;
                cleanState();
                const sentinel = last.provider === "antigravity-gemini" ? "claude" : "antigravity-gemini";
                const final = cooldowns.cooldownProvider(sentinel, {
                    now: NOW,
                    ...last.args
                });
                // A hard limit that carried a future reset is held to exactly the
                // provider's own deadline, which is deliberately not bounded by the
                // router-chosen ceilings: the ceiling only bounds the ladder a limit
                // with no stated reset climbs.
                const statedReset = typeof last.args.resetsAt === "string" ? Date.parse(last.args.resetsAt) : NaN;
                if (last.args.structured === true && Number.isFinite(statedReset) && statedReset > NOW) {
                    assert.equal(final.durationMs, statedReset - NOW, `${name}: a stated future reset is held whole`);
                    continue;
                }
                assert.ok(
                    final.durationMs <=
                        Math.max(
                            contract.constants.providerCooldownMaxMs,
                            contract.constants.hardCooldownMaxMs,
                            contract.constants.probeCooldownMaxMs
                        ),
                    `${name}: durationMs must respect the contract ceilings`
                );
            } finally {
                cleanState();
            }
        }
    });
});
