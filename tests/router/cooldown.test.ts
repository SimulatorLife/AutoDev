import assert from "node:assert/strict";
import test from "node:test";

import { COOLDOWN_CONFIG, doesHardCooldownBlockAttempt, ProviderCooldowns } from "@simulatorlife/autodev-runtime/router/cooldown";

import { createCooldownDeltaRequest, mergeObservedCooldownDelta } from "../../runtime/src/router/cooldown/shared-delta.ts";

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

test("malformed historical cooldown start times do not conceal a valid provider hold", () => {
    const until = NOW + 60_000;
    const resetsAt = new Date(until).toISOString();
    const oldEntry = { provider: "claude", kind: "hard" as const, failureClass: "quota_exhausted", since: 1e20, until, resetsAt };
    const restored = new ProviderCooldowns();
    restored.restorePersistedEntries([oldEntry], NOW);
    const hold = restored.get("claude", NOW);
    assert.ok(hold);
    const described = restored.describe(hold, NOW);
    assert.equal(described.until, resetsAt);
    assert.equal(described.resetsAt, resetsAt);
    assert.equal(described.failureClass, "quota_exhausted");
    assert.equal(described.since, undefined);
    assert.equal(described.lastResortEligible, false);
    assert.equal(restored.isCooling("claude", NOW), true);
    const synced = new ProviderCooldowns();
    synced.restoreSyncState(restored.snapshotSyncState());
    const syncedHold = synced.get("claude", NOW);
    assert.ok(syncedHold);
    assert.deepEqual(synced.describe(syncedHold, NOW), described);
    const normal = new ProviderCooldowns();
    normal.restorePersistedEntries([{ ...oldEntry, since: NOW - 1000 }], NOW);
    const normalHold = normal.get("claude", NOW);
    assert.ok(normalHold);
    assert.equal(normal.describe(normalHold, NOW).since, new Date(NOW - 1000).toISOString());
});

test("restores a valid declared reset if the persisted deadline cannot be represented", () => {
    const until = NOW + 60_000;
    const resetsAt = new Date(until).toISOString();
    const entry = { kind: "hard" as const, failureClass: "quota_exhausted", since: NOW, until: 1e20, resetsAt };
    const restored = new ProviderCooldowns();
    restored.restorePersistedEntries(
        [
            { ...entry, provider: "claude" },
            { ...entry, provider: "codex", resetsAt: null },
            { ...entry, provider: "valid", until: NOW + 30_000 },
            { ...entry, provider: "valid", resetsAt: null }
        ],
        NOW
    );
    const hold = restored.get("claude", NOW);
    assert.ok(hold);
    assert.equal(restored.describe(hold, NOW).until, resetsAt);
    assert.equal(restored.describe(hold, NOW).lastResortEligible, false);
    assert.equal(restored.get("codex", NOW), null, "invalid deadline with no valid reset cannot create an indefinite hold");
    assert.equal(restored.get("valid", NOW)?.until, NOW + 30_000, "invalid evidence never replaces a valid persisted deadline");
});

test("the shared cooldown authority rejects an unrepresentable deadline before replacing its valid state", () => {
    const state = new ProviderCooldowns();
    state.cooldownProvider("claude", { now: NOW, failureClass: "quota_exhausted", structured: true });
    const previous = state.snapshotSyncState();
    const original = structuredClone(previous);
    const observation = { epoch: "00000000-0000-4000-8000-000000000001", revisions: { claude: 1 } };
    const hold = previous.cooldowns.claude;
    assert.ok(hold);
    const request = (until: number) =>
        createCooldownDeltaRequest(observation, {
            cooldowns: { upsert: { claude: { ...hold, until } }, remove: [] },
            modelCooldowns: { upsert: {}, remove: [] },
            probeCooldowns: { upsert: {}, remove: [] },
            failureStreaks: { upsert: {}, remove: [] },
            probeStreaks: { upsert: {}, remove: [] }
        });
    const extendedUntil = hold.until + 1000;
    const valid = mergeObservedCooldownDelta(previous, observation, request(extendedUntil), true, NOW);
    assert.equal(valid.snapshot.cooldowns.claude?.until, extendedUntil, "the same request shape is accepted with a valid deadline");
    assert.throws(() => mergeObservedCooldownDelta(previous, observation, request(1e20), true, NOW), /"until"/u);
    assert.deepEqual(previous, original, "rejected evidence leaves the input snapshot intact");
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

    // No successful result can establish recovery from a currently active hold.
    cooldowns.captureAdmittedSettlement("antigravity-claude-gpt", "claude-sonnet-5-5-medium", NOW)(true, NOW + 1);
    assert.equal(cooldowns.get("antigravity-claude-gpt", NOW)?.kind, "hard");
    const retryAt = NOW + COOLDOWN_CONFIG.hardCooldownMs;
    cooldowns.captureAdmittedSettlement("antigravity-claude-gpt", "claude-sonnet-5-5-medium", retryAt)(true, retryAt + 1);
    assert.equal(cooldowns.get("antigravity-claude-gpt", retryAt), null);
    assert.equal(cooldowns.failureStreak("antigravity-claude-gpt"), 0);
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

    const retryAt = NOW + first.durationMs + second.durationMs;
    cooldowns.captureAdmittedSettlement("claude", "claude-opus-5-5", retryAt)(true, retryAt);
    const afterSuccess = cooldowns.cooldownProvider("claude", {
        now: retryAt + 1000,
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

    const retryAt = NOW + first.durationMs + second.durationMs + third.durationMs;
    cooldowns.captureAdmittedSettlement("gemini", "gemini-2.5-pro", retryAt)(true, retryAt);
    const reset = cooldowns.cooldownProvider("gemini", {
        now: retryAt,
        failureClass: "authentication"
    });
    assert.equal(reset.streak, 1);
    assert.equal(reset.durationMs, COOLDOWN_CONFIG.providerCooldownMs);
});

test("a model that keeps refusing is held longer each time, alone, until it works or is cleared", () => {
    const provider = "opencli-chatgpt";
    const model = "opencli-chatgpt-balanced";
    const other = "opencli-chatgpt-advanced";
    const { providerCooldownMs: first, providerCooldownMaxMs: maximum } = COOLDOWN_CONFIG;
    let now = NOW;
    const refuse = (cooldowns: ProviderCooldowns, refused = model) => {
        const result = cooldowns.cooldownProvider(provider, { now, failureClass: "model_unavailable", model: refused });
        now = result.cooldownUntil;
        return result.durationMs;
    };
    const cooldowns = new ProviderCooldowns();
    assert.deepEqual([refuse(cooldowns), refuse(cooldowns), refuse(cooldowns)], [first, first * 2, first * 4]);
    assert.equal(cooldowns.failureStreak(provider), 0, "the provider itself did not fail");
    assert.equal(refuse(cooldowns, other), first, "another model starts its own count");
    for (let attempt = 0; attempt < 20; attempt += 1) refuse(cooldowns);
    assert.equal(refuse(cooldowns), maximum);

    const synced = new ProviderCooldowns();
    synced.restoreSyncState(cooldowns.snapshotSyncState());
    assert.equal(refuse(synced), maximum, "another Router process continues the count");

    cooldowns.captureAdmittedSettlement(provider, other, now)(true, now);
    assert.equal(refuse(cooldowns), maximum, "another model's success proves nothing about this one");
    cooldowns.captureAdmittedSettlement(provider, model, now)(true, now);
    assert.equal(refuse(cooldowns), first);

    refuse(cooldowns);
    cooldowns.clearModel(provider, model);
    assert.equal(refuse(cooldowns), first);
    refuse(cooldowns);
    cooldowns.clear(provider);
    assert.equal(refuse(cooldowns), first);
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

test("admitted settlement fences preserve newer evidence, isolate models and providers, and settle exactly once", () => {
    const provider = "claude";
    const model = "sonnet";
    const cooldowns = new ProviderCooldowns();
    const past = cooldowns.cooldownProvider(provider, { now: NOW, failureClass: "unavailable" });
    const retryAt = NOW + past.durationMs;
    const admitted = cooldowns.captureAdmittedSettlement(provider, model, retryAt);
    cooldowns.cooldownProvider("codex", { now: retryAt, failureClass: "unavailable" });
    cooldowns.cooldownProvider(provider, { now: retryAt, failureClass: "model_unavailable", model: "opus" });
    admitted(true, retryAt + 1);
    assert.equal(cooldowns.failureStreak(provider), 0);
    assert.ok(cooldowns.get(provider, retryAt + 1, "opus"));
    assert.ok(cooldowns.get("codex", retryAt + 1));
    const beforeNewFailure = cooldowns.captureAdmittedSettlement(provider, model, retryAt + 2);
    cooldowns.cooldownProvider(provider, { now: retryAt + 3, failureClass: "quota_exhausted", structured: true });
    const hard = cooldowns.get(provider, retryAt + 4, model);
    assert.ok(hard);
    admitted(true, retryAt + 4);
    beforeNewFailure(true, hard.until + 1);
    assert.equal(cooldowns.failureStreak(provider), 1, "a newer failure still owns its ladder even after its hold expires");
    const refused = cooldowns.captureAdmittedSettlement(provider, model, hard.until + 2);
    refused(false, hard.until + 2);
    refused(true, hard.until + 3);
    assert.equal(cooldowns.failureStreak(provider), 1);
    const recovered = cooldowns.captureAdmittedSettlement(provider, model, hard.until + 4);
    recovered(true, hard.until + 5);
    assert.equal(cooldowns.failureStreak(provider), 0);
});

test("restored newer same-scope evidence invalidates an admission even when its values later return", () => {
    const cooldowns = new ProviderCooldowns();
    const provider = "claude";
    const model = "sonnet";
    const first = cooldowns.cooldownProvider(provider, { now: NOW, failureClass: "unavailable" });
    const retryAt = NOW + first.durationMs;
    const before = cooldowns.snapshotSyncState();
    const admitted = cooldowns.captureAdmittedSettlement(provider, model, retryAt);
    const observed = new ProviderCooldowns();
    observed.restoreSyncState(before);
    observed.cooldownProvider(provider, { now: retryAt, failureClass: "unavailable" });
    cooldowns.restoreSyncState(observed.snapshotSyncState());
    cooldowns.restoreSyncState(before);
    admitted(true, retryAt + 1);
    assert.equal(cooldowns.failureStreak(provider), 1, "equal numeric values do not restore the prior admission fence");
});

test("a longer probe-only observation cannot turn an active request quota hold into clearable probe evidence", () => {
    const config = { ...COOLDOWN_CONFIG, probeCooldownMs: 120_000, probeCooldownMaxMs: 120_000 };
    const resetsAt = new Date(NOW + 10_000).toISOString();
    for (const probeFirst of [true, false]) {
        const cooldowns = new ProviderCooldowns(config);
        if (probeFirst) cooldowns.cooldownProvider("claude", { now: NOW, failureClass: "probe_unavailable" });
        cooldowns.cooldownProvider("claude", { now: NOW + 1, failureClass: "quota_exhausted", resetsAt, structured: true });
        if (!probeFirst) cooldowns.cooldownProvider("claude", { now: NOW + 2, failureClass: "probe_unavailable" });
        assert.equal(cooldowns.probeFailureStreak("claude"), 1);
        const hold = cooldowns.get("claude", NOW + 3);
        assert.equal(hold?.kind, "hard");
        assert.equal(hold?.until, Date.parse(resetsAt));
        const restored = new ProviderCooldowns(config);
        restored.restoreSyncState(cooldowns.snapshotSyncState());
        assert.equal(restored.get("claude", Date.parse(resetsAt) + 1)?.kind, "probe", "the longer independent backoff remains after quota expiry");
        cooldowns.clearProbeFailures("claude");
        assert.equal(cooldowns.probeFailureStreak("claude"), 0);
        assert.deepEqual(cooldowns.get("claude", NOW + 3), hold);
    }
});

test("legacy in-memory probe-only records normalize to the independent track without extending request deadlines", () => {
    const cooldowns = new ProviderCooldowns();
    cooldowns.restoreSyncState({
        cooldowns: {
            claude: { kind: "probe", failureClass: "probe_unavailable", since: NOW, until: NOW + 40_000, resetsAt: null }
        },
        probeStreaks: { claude: 2 }
    });
    assert.equal(cooldowns.snapshotSyncState().cooldowns.claude, undefined);
    assert.equal(cooldowns.snapshotSyncState().probeCooldowns.claude?.until, NOW + 40_000);
    cooldowns.cooldownProvider("claude", {
        now: NOW + 1,
        failureClass: "quota_exhausted",
        structured: true,
        resetsAt: new Date(NOW + 10_000).toISOString()
    });
    assert.equal(cooldowns.get("claude", NOW + 2)?.kind, "hard");
    assert.equal(cooldowns.get("claude", NOW + 10_001)?.kind, "probe");
    cooldowns.clearProbeFailures("claude");
    assert.equal(cooldowns.get("claude", NOW + 10_001), null);
});
