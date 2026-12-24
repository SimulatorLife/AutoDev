import assert from "node:assert/strict";
import test from "node:test";

import { COOLDOWN_CONFIG, doesHardCooldownBlockAttempt, ProviderCooldowns } from "@simulatorlife/autodev-runtime/router/cooldown";

const NOW = 1_700_000_000_000;

test("typed cooldowns preserve config, probe, transient, and hard ladders", () => {
    const cooldowns = new ProviderCooldowns();
    assert.equal(
        cooldowns.cooldownProvider("claude", {
            now: NOW,
            failureClass: "authentication"
        }).kind,
        "config"
    );
    cooldowns.clear("claude");
    assert.equal(
        cooldowns.cooldownProvider("claude", {
            now: NOW,
            failureClass: "probe_unavailable"
        }).durationMs,
        COOLDOWN_CONFIG.probeCooldownMs
    );
    cooldowns.clear("claude");
    assert.equal(cooldowns.cooldownProvider("claude", { now: NOW }).durationMs, COOLDOWN_CONFIG.providerCooldownMs);
    const reset = new Date(NOW + 3_600_000).toISOString();
    const hard = cooldowns.cooldownProvider("claude", {
        now: NOW,
        failureClass: "quota_exhausted",
        resetsAt: reset,
        structured: true
    });
    assert.equal(hard.kind, "hard");
    assert.equal(hard.cooldownUntil, NOW + 3_600_000);
});

test("an inferred hard-limit class with a stated future reset holds a hard cooldown up to hardCooldownMaxMs", () => {
    const cooldowns = new ProviderCooldowns();
    const resetMs = 24 * 60_000 + 43_000;
    const reset = new Date(NOW + resetMs).toISOString();
    const inferred = cooldowns.cooldownProvider("antigravity-claude-gpt", {
        now: NOW,
        failureClass: "quota_exhausted",
        resetsAt: reset,
        structured: false,
        model: "claude-opus-5-5-high"
    });
    assert.equal(inferred.kind, "hard");
    assert.equal(inferred.durationMs, resetMs);
    assert.equal(inferred.cooldownUntil, NOW + resetMs);
    assert.equal(inferred.resetsAt, reset);
    assert.equal(cooldowns.get("antigravity-claude-gpt", NOW + 1)?.resetsAt, reset);
    assert.equal(cooldowns.persistedEntries().length, 1);

    // Far-future inferred reset is bounded by hardCooldownMaxMs, while reported stays unbounded.
    const farResetMs = 30 * 24 * 60 * 60_000;
    const farReset = new Date(NOW + farResetMs).toISOString();
    const capped = cooldowns.cooldownProvider("antigravity-gemini", {
        now: NOW,
        failureClass: "session_limit",
        resetsAt: farReset,
        structured: false
    });
    assert.equal(capped.kind, "hard");
    assert.equal(capped.durationMs, cooldowns.config.hardCooldownMaxMs);
    assert.equal(capped.cooldownUntil, NOW + cooldowns.config.hardCooldownMaxMs);
    assert.equal(capped.resetsAt, farReset);

    const unbounded = cooldowns.cooldownProvider("codex", {
        now: NOW,
        failureClass: "quota_exhausted",
        resetsAt: farReset,
        structured: true
    });
    assert.equal(unbounded.kind, "hard");
    assert.equal(unbounded.durationMs, farResetMs);
});

test("an inferred hard-limit class without a future reset stays on the transient ladder", () => {
    const cooldowns = new ProviderCooldowns();
    const noReset = cooldowns.cooldownProvider("minimax", {
        now: NOW,
        failureClass: "quota_exhausted",
        resetsAt: null,
        structured: false
    });
    assert.equal(noReset.kind, "transient");
    assert.equal(noReset.durationMs, cooldowns.config.providerCooldownMs);
    assert.equal(cooldowns.persistedEntries().length, 0);

    const pastReset = new Date(NOW - 5000).toISOString();
    const past = cooldowns.cooldownProvider("antigravity-gemini", {
        now: NOW,
        failureClass: "quota_exhausted",
        resetsAt: pastReset,
        structured: false
    });
    assert.equal(past.kind, "transient");
    assert.equal(past.resetsAt, pastReset);
});

test("typed cooldowns keep monotonic deadlines, last-resort policy, and retry summaries", () => {
    const cooldowns = new ProviderCooldowns(undefined, {
        isProviderEnabled: (provider, _role) => provider !== "disabled"
    });
    const reset = new Date(NOW + 3_600_000).toISOString();
    cooldowns.cooldownProvider("claude", {
        now: NOW,
        failureClass: "quota_exhausted",
        resetsAt: reset,
        structured: true
    });
    cooldowns.cooldownProvider("claude", {
        now: NOW,
        failureClass: "authentication"
    });
    const entry = cooldowns.get("claude", NOW + 1);
    assert.equal(entry?.kind, "hard");
    assert.equal(cooldowns.allowsLastResort(entry, NOW + 1), false);
    assert.equal(cooldowns.nextRetryMs([{ provider: "claude", model: "claude-opus-5-5" }], NOW + 1), 3_599_999);
    assert.deepEqual(
        cooldowns.summary(
            [
                { provider: "claude", model: "claude-opus-5-5" },
                { provider: "disabled", model: "disabled-model" }
            ],
            NOW + 1
        ),
        [
            {
                provider: "claude",
                model: "claude-opus-5-5",
                state: "hard",
                failureClass: "quota_exhausted",
                resetsAt: reset,
                retryAfterMs: 3_599_999,
                detail: null
            },
            {
                provider: "disabled",
                model: "disabled-model",
                state: "disabled",
                failureClass: "provider_disabled",
                resetsAt: null,
                retryAfterMs: 0,
                detail: null
            }
        ]
    );
});

test("typed cooldown persistence restores only future hard entries and keeps their deadlines", () => {
    const source = new ProviderCooldowns();
    source.cooldownProvider("claude", {
        now: NOW,
        failureClass: "quota_exhausted",
        structured: true
    });
    source.cooldownProvider("minimax", { now: NOW, failureClass: "throttled" });
    const persisted = source.persistedEntries();
    assert.deepEqual(
        persisted.map((entry) => entry.provider),
        ["claude"]
    );

    const restored = new ProviderCooldowns();
    restored.restorePersistedEntries([...persisted, { provider: "expired", kind: "hard", until: NOW - 1 }], NOW);
    assert.equal(restored.isCooling("claude", NOW + 1), true);
    assert.equal(restored.isCooling("minimax", NOW + 1), false);
    assert.equal(restored.isCooling("expired", NOW + 1), false);
    // The restored deadline is the one that was persisted, not a fresh window.
    assert.equal(restored.get("claude", NOW + 1)?.until, persisted.find((entry) => entry.provider === "claude")?.until);
});

test("a hard cooldown with a reset days out stays blocking past the hard ceiling", () => {
    // A weekly quota that resets in three days is a fact the provider reported,
    // not a router-chosen window: the route stays ineligible until that reset,
    // however far past the router's own hard ceiling the reset falls.
    const cooldowns = new ProviderCooldowns();
    const resetsAt = new Date(NOW + 3 * 86_400_000).toISOString();
    const hard = cooldowns.cooldownProvider("claude", {
        now: NOW,
        failureClass: "quota_exhausted",
        resetsAt,
        structured: true
    });
    assert.equal(hard.kind, "hard");
    assert.equal(hard.cooldownUntil, Date.parse(resetsAt));
    assert.ok(hard.durationMs > COOLDOWN_CONFIG.hardCooldownMaxMs);

    const sevenHoursLater = NOW + 7 * 3_600_000;
    const entry = cooldowns.get("claude", sevenHoursLater);
    assert.equal(entry?.kind, "hard");
    assert.equal(entry?.until, Date.parse(resetsAt));
    assert.equal(doesHardCooldownBlockAttempt(entry, sevenHoursLater), true);
    assert.equal(cooldowns.allowsLastResort(entry, sevenHoursLater), false);
    assert.equal(cooldowns.nextRetryMs([{ provider: "claude", model: "claude-opus-5-5" }], sevenHoursLater), Date.parse(resetsAt) - sevenHoursLater);

    // The entry lapses when the reset arrives: the provider's own deadline
    // revalidates the route, and nothing else keeps it out.
    assert.equal(cooldowns.get("claude", Date.parse(resetsAt)), null);
});

test("a restored hard cooldown keeps the deadline it was persisted with", () => {
    const source = new ProviderCooldowns();
    const resetsAt = new Date(NOW + 3 * 86_400_000).toISOString();
    source.cooldownProvider("claude", {
        now: NOW,
        failureClass: "quota_exhausted",
        resetsAt,
        structured: true
    });
    const persisted = source.persistedEntries();

    // The router restarts seven hours later: the restored cooldown still ends
    // at the provider's reset instead of starting a fresh window.
    const restartedAt = NOW + 7 * 3_600_000;
    const restored = new ProviderCooldowns();
    restored.restorePersistedEntries(persisted, restartedAt);
    const entry = restored.get("claude", restartedAt + 1);
    assert.equal(entry?.kind, "hard");
    assert.equal(entry?.until, Date.parse(resetsAt));
    assert.equal(entry?.resetsAt, resetsAt);
    assert.equal(entry?.since, NOW);
    assert.equal(doesHardCooldownBlockAttempt(entry, restartedAt + 1), true);
    assert.equal(restored.allowsLastResort(entry, restartedAt + 1), false);
});

test("Antigravity model-family routes keep independent cooldown state", () => {
    const cooldowns = new ProviderCooldowns();
    cooldowns.cooldownProvider("antigravity-claude-gpt", {
        now: NOW,
        model: "claude-opus-5-5-high",
        failureClass: "quota_exhausted",
        structured: true
    });
    // A response on the Claude/GPT-OSS route cools that route...
    assert.equal(cooldowns.get("antigravity-claude-gpt", NOW)?.kind, "hard");
    assert.equal(cooldowns.get("antigravity-claude-gpt", NOW, "gpt-oss-120b-medium")?.kind, "hard");
    // ...while the Gemini route keeps serving.
    assert.equal(cooldowns.get("antigravity-gemini", NOW), null);

    // A hard limit persists and restores against its own provider.
    const restored = new ProviderCooldowns();
    restored.restorePersistedEntries(cooldowns.persistedEntries(), NOW);
    assert.equal(restored.get("antigravity-claude-gpt", NOW + 1)?.kind, "hard");
    assert.equal(restored.get("antigravity-gemini", NOW + 1), null);

    // A success on the provider clears it.
    cooldowns.clearAfterSuccess("antigravity-claude-gpt", "claude-sonnet-5-5-medium");
    assert.equal(cooldowns.get("antigravity-claude-gpt", NOW), null);
});

test("retry deadlines ignore non-retryable model configuration cooldowns", () => {
    const cooldowns = new ProviderCooldowns();
    cooldowns.cooldownProvider("claude", {
        now: NOW,
        failureClass: "invalid_model",
        model: "claude-opus-5-5"
    });
    assert.equal(cooldowns.nextRetryMs([{ provider: "claude", model: "claude-opus-5-5" }], NOW), 0);
});

test("structured hard cooldown without resetsAt escalates exponentially and resets on success", () => {
    const cooldowns = new ProviderCooldowns();
    const first = cooldowns.cooldownProvider("claude", {
        now: NOW,
        failureClass: "quota_exhausted",
        structured: true
    });
    assert.equal(first.kind, "hard");
    assert.equal(first.streak, 1);
    assert.equal(first.durationMs, COOLDOWN_CONFIG.hardCooldownMs);

    const second = cooldowns.cooldownProvider("claude", {
        now: NOW + first.durationMs,
        failureClass: "quota_exhausted",
        structured: true
    });
    assert.equal(second.kind, "hard");
    assert.equal(second.streak, 2);
    assert.equal(second.durationMs, COOLDOWN_CONFIG.hardCooldownMs * 2);

    cooldowns.clearAfterSuccess("claude", "claude-opus-5-5");
    const afterSuccess = cooldowns.cooldownProvider("claude", {
        now: NOW + first.durationMs + 1000,
        failureClass: "quota_exhausted",
        structured: true
    });
    assert.equal(afterSuccess.streak, 1);
    assert.equal(afterSuccess.durationMs, COOLDOWN_CONFIG.hardCooldownMs);
});

test("repeated config cooldowns escalate backoff and reset on success", () => {
    const cooldowns = new ProviderCooldowns();
    const first = cooldowns.cooldownProvider("gemini", {
        now: NOW,
        failureClass: "authentication"
    });
    assert.equal(first.kind, "config");
    assert.equal(first.streak, 1);
    assert.equal(first.durationMs, COOLDOWN_CONFIG.providerCooldownMs);

    const second = cooldowns.cooldownProvider("gemini", {
        now: NOW + first.durationMs,
        failureClass: "authentication"
    });
    assert.equal(second.kind, "config");
    assert.equal(second.streak, 2);
    assert.equal(second.durationMs, COOLDOWN_CONFIG.providerCooldownMs * 2);

    const third = cooldowns.cooldownProvider("gemini", {
        now: NOW + first.durationMs + second.durationMs,
        failureClass: "authentication"
    });
    assert.equal(third.streak, 3);
    assert.ok(third.durationMs > second.durationMs);
    assert.ok(third.durationMs <= COOLDOWN_CONFIG.providerCooldownMaxMs);

    cooldowns.clearAfterSuccess("gemini", "gemini-2.5-pro");
    const reset = cooldowns.cooldownProvider("gemini", {
        now: NOW + first.durationMs + second.durationMs + third.durationMs,
        failureClass: "authentication"
    });
    assert.equal(reset.streak, 1);
    assert.equal(reset.durationMs, COOLDOWN_CONFIG.providerCooldownMs);
});

test("settled model unavailability persists its exact model and deadline without claiming a quota reset", () => {
    const source = new ProviderCooldowns();
    const provider = "opencli-chatgpt";
    const model = "opencli-chatgpt-balanced";
    const detail = "ChatGPT model selection is disabled for Balanced.";
    const refusal = source.cooldownProvider(provider, { now: NOW, failureClass: "model_unavailable", model, detail });
    source.cooldownProvider(provider, { now: NOW, failureClass: "invalid_model", model: "unrecognized" });
    assert.equal(source.get(provider, NOW), null);
    assert.equal(source.get(provider, NOW, "opencli-chatgpt-advanced"), null);
    assert.equal(refusal.resetsAt, null);
    assert.equal(source.allowsLastResort(source.get(provider, NOW, model), NOW), false);
    assert.equal(source.persistedEntries().length, 1);
    const restored = new ProviderCooldowns();
    restored.restorePersistedEntries(source.persistedEntries(), NOW + 1);
    assert.deepEqual(restored.get(provider, NOW + 1, model), source.get(provider, NOW, model));
    assert.equal(restored.get(provider, NOW + 1, "unrecognized"), null);
    assert.equal(restored.get(provider, refusal.cooldownUntil, model), null);
});
