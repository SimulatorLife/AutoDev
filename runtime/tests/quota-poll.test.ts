import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import type { QuotaAxiResponse } from "quota-axi";

import { claudeCollectorCredential, isClaudeSubscriptionQuotaRead, readClaudeQuotaCredential } from "../src/providers/claude-credential.ts";
import { readCodexQuotaCredential } from "../src/providers/codex-auth.ts";
import { mergeQuotaPollPersistence, QUOTA_READ_INTERVAL_MS, quotaAxiArguments, QuotaPoll, type QuotaPollPlan } from "../src/router/quota-poll.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";

type QuotaProvider = QuotaAxiResponse["providers"][number];

function report(providers: readonly QuotaProvider[], generatedAt = "2026-11-15T16:40:18.000Z"): QuotaAxiResponse {
    return { generatedAt, schemaVersion: 5, providers: [...providers] };
}

function provider(name: string, overrides: Partial<QuotaProvider> = {}): QuotaProvider {
    return {
        provider: name,
        windows: [],
        state: { status: "fresh", stale: false },
        ...overrides
    } as QuotaProvider;
}

const NOW = Date.parse("2026-11-15T16:40:18.000Z");
const MINUTE = 60_000;
const CLAUDE_INTERVAL = QUOTA_READ_INTERVAL_MS.claude!;
const CLAUDE_CREDENTIAL = { accountId: null, generation: "a".repeat(64) };
const CLAUDE_SOURCE = {
    source: "oauth" as const,
    attempts: [{ source: "env", status: "success" as const }]
};
function fixturePoll(intervals?: Readonly<Record<string, number>>): QuotaPoll {
    return new QuotaPoll({
        ...(intervals && { intervals }),
        credentials: { claude: () => CLAUDE_CREDENTIAL }
    });
}

const SESSION_WINDOW = {
    id: "five_hour",
    label: "session",
    kind: "session",
    percentUsed: 6,
    percentRemaining: 94,
    resetsAt: "2026-11-15T20:40:00.000Z"
} as QuotaProvider["windows"][number];

const RATE_LIMITED_CLAUDE = provider("claude", {
    state: {
        status: "rate_limited",
        stale: false,
        error: "Claude quota endpoint rate limited",
        retryAfter: "2026-11-15T17:38:15.000Z"
    }
});

const FULL_READ: QuotaPollPlan = { providers: null, deferred: new Set() };

/**
The plan a read at `at` would make.
*/
function planAt(poll: QuotaPoll, at: number): QuotaPollPlan | null {
    return poll.beginRead(at)?.plan ?? null;
}

/**
A poll that has made one full read of `providers` at `at`.
*/
function pollAfterRead(providers: readonly QuotaProvider[], intervals?: Readonly<Record<string, number>>): QuotaPoll {
    const poll = fixturePoll(intervals);
    assert.deepEqual(planAt(poll, NOW), FULL_READ);
    poll.beginRead(NOW)!.accept(report(providers), NOW);
    return poll;
}

test("the first read asks every provider quota-axi knows", () => {
    const poll = new QuotaPoll();
    assert.equal(poll.report, null);
    assert.deepEqual(planAt(poll, NOW), FULL_READ);
});

test("a provider that was refused is not read again before its retry moment", () => {
    const poll = pollAfterRead([RATE_LIMITED_CLAUDE, provider("codex")]);

    const plan = planAt(poll, NOW + CLAUDE_INTERVAL + MINUTE);
    assert.deepEqual(plan?.providers, ["codex"]);
    assert.deepEqual([...(plan?.deferred ?? [])], ["claude"]);
});

test("a stale reading served under a refusal is held to the same retry moment", () => {
    // quota-axi answers a refused Claude read with its last good windows marked
    // stale, and the refusal's retry moment rides on that stale entry. Asking
    // again before it is still the request the vendor asked us not to make.
    const poll = pollAfterRead([
        provider("claude", {
            windows: [SESSION_WINDOW],
            state: {
                status: "stale",
                stale: true,
                refreshedAt: "2026-11-15T16:20:00.000Z",
                error: "Claude quota endpoint rate limited",
                retryAfter: "2026-11-15T17:38:15.000Z"
            }
        }),
        provider("codex")
    ]);

    const plan = planAt(poll, NOW + CLAUDE_INTERVAL + MINUTE);
    assert.deepEqual(plan?.providers, ["codex"]);
    assert.ok(plan?.deferred.has("claude"));
});

test("a retry moment that has passed is asked again", () => {
    const poll = pollAfterRead([RATE_LIMITED_CLAUDE]);
    assert.deepEqual(planAt(poll, Date.parse("2026-11-15T17:38:16.000Z")), FULL_READ);
});

test("a refusal that names no retry moment waits only for the read interval", () => {
    const poll = pollAfterRead([provider("claude", { state: { status: "rate_limited", stale: false } })]);

    assert.equal(planAt(poll, NOW + MINUTE), null);
    assert.deepEqual(planAt(poll, NOW + CLAUDE_INTERVAL), FULL_READ);
});

test("Claude's quota is read at most once per its read interval", () => {
    // Each Claude read spends a small inference call, and the vendor rations
    // its quota reads, so a sixty-second poll is never right for Claude. Every
    // other provider is still read every tick.
    assert.ok(CLAUDE_INTERVAL >= 5 * MINUTE);
    const poll = pollAfterRead([provider("claude", { windows: [SESSION_WINDOW] }), provider("codex")]);

    for (let tick = 1; tick * MINUTE < CLAUDE_INTERVAL; tick += 1) {
        const read = poll.beginRead(NOW + tick * MINUTE)!;
        assert.deepEqual(read.plan.providers, ["codex"], `tick ${tick}`);
        read.accept(report([provider("codex")]), NOW + tick * MINUTE);
    }
    assert.deepEqual(planAt(poll, NOW + CLAUDE_INTERVAL), FULL_READ);
});

test("providers without a read interval are read on every tick", () => {
    const poll = pollAfterRead([
        provider("codex"),
        provider("copilot", { state: { status: "unavailable", stale: false } }),
        provider("minimax", { state: { status: "auth_required", stale: false } })
    ]);

    assert.deepEqual(planAt(poll, NOW + MINUTE), FULL_READ);
});

test("a tick on which every provider is waiting reads nothing", () => {
    const poll = pollAfterRead([RATE_LIMITED_CLAUDE]);
    assert.equal(planAt(poll, NOW + MINUTE), null);
});

test("a deferred provider keeps its own entry while it waits", () => {
    // The entry is the report's own: its state, its windows, its error and its
    // retry moment are carried forward unchanged, so the Console keeps drawing
    // what was last read and saying why it is not newer.
    const poll = pollAfterRead([RATE_LIMITED_CLAUDE, provider("codex")]);
    const at = NOW + MINUTE;
    const read = poll.beginRead(at)!;

    read.accept(report([provider("codex")], "2026-11-15T16:41:18.000Z"), at);
    const merged = poll.report!;
    assert.deepEqual(
        merged.providers.map((entry) => entry.provider),
        ["codex", "claude"]
    );
    assert.deepEqual(
        merged.providers.find((entry) => entry.provider === "claude"),
        RATE_LIMITED_CLAUDE
    );
    assert.equal(merged.generatedAt, "2026-11-15T16:41:18.000Z");
});

test("a read with nothing deferred is the report that was read", () => {
    const poll = pollAfterRead([provider("codex")]);
    const next = report([provider("claude")], "2026-11-15T16:41:18.000Z");
    poll.beginRead(NOW + MINUTE)!.accept(next, NOW + MINUTE);
    assert.deepEqual(poll.report, next);
});

test("a restarted router keeps the retry moment and the read interval", () => {
    // Every router restart used to start from an empty record and ask every
    // vendor at once, spending a refused provider's read the moment it came up.
    const before = pollAfterRead([RATE_LIMITED_CLAUDE, provider("minimax", { windows: [SESSION_WINDOW] })]);
    const persisted = structuredClone(before.persistenceSnapshot());

    const after = new QuotaPoll({
        intervals: { claude: CLAUDE_INTERVAL, minimax: 10 * MINUTE }
    });
    assert.equal(after.restore(persisted), true);
    assert.deepEqual(after.report, before.report);
    assert.equal(planAt(after, NOW + 2 * MINUTE), null);
    assert.deepEqual(planAt(after, NOW + 10 * MINUTE)?.providers, ["minimax"]);
});

test("a report that is not quota-axi's own is refused and the last report is kept", () => {
    // The poll publishes quota-axi's report, not something shaped like it. A
    // read that produced anything else leaves the poll with the report it
    // already had rather than with a half-parsed one.
    const poll = pollAfterRead([provider("claude")], {});
    assert.throws(
        () => poll.beginRead(NOW + MINUTE)!.accept({ generatedAt: "not a time", providers: [] } as never, NOW + MINUTE),
        /Invalid quota-axi report/u
    );
    assert.deepEqual(
        poll.report?.providers.map((entry) => entry.provider),
        ["claude"]
    );
});

test("a malformed persisted record is discarded and the poll reads everything", () => {
    for (const value of [
        null,
        "report",
        { report: { generatedAt: 1, providers: [] }, readAt: {} },
        { report: { generatedAt: "x", providers: [{ provider: "claude" }] } }
    ]) {
        const poll = pollAfterRead([RATE_LIMITED_CLAUDE]);
        assert.equal(poll.restore(value), false);
        assert.equal(poll.report, null);
        assert.deepEqual(planAt(poll, NOW), FULL_READ);
    }
});

test("a persisted record with unusable read times keeps only the usable ones", () => {
    const poll = new QuotaPoll();
    const claudeProvider = provider("claude");
    assert.equal(
        poll.restore({
            report: report([claudeProvider]),
            readAt: { claude: "yesterday", codex: NOW }
        }),
        true
    );
    assert.deepEqual(poll.persistenceSnapshot().readAt, { codex: NOW });
    assert.deepEqual(planAt(poll, NOW + MINUTE), FULL_READ);
});

test("a read that includes Claude reads it through Claude Code inference", () => {
    // The bridge's token lacks the profile scope the OAuth usage endpoint
    // needs, so quota-axi can read Claude only from an inference call.
    assert.deepEqual(quotaAxiArguments(FULL_READ), ["--json", "--full", "--no-credential-refresh", "--allow-claude-inference"]);
    assert.deepEqual(
        quotaAxiArguments({
            providers: ["claude", "codex"],
            deferred: new Set(["agy"])
        }),
        ["--json", "--full", "--no-credential-refresh", "--provider=claude,codex", "--allow-claude-inference"]
    );
});

test("a read without Claude never asks for inference", () => {
    // quota-axi rejects the inference flag on a read that leaves Claude out.
    assert.deepEqual(quotaAxiArguments({ providers: ["codex"], deferred: new Set(["claude"]) }), [
        "--json",
        "--full",
        "--no-credential-refresh",
        "--provider=codex"
    ]);
});

function exhaustedProvider(
    name: string,
    scope = "all_models",
    windowId = "weekly",
    reset: string | undefined = new Date(NOW + 7 * 86_400_000).toISOString()
): QuotaProvider {
    return provider(name, {
        ...(name === "claude" && CLAUDE_SOURCE),
        windows: [
            {
                id: windowId,
                label: windowId,
                kind: "weekly",
                ...(reset && { resetsAt: reset })
            }
        ],
        quotaSemantics: {
            status: "known",
            effectiveAvailability: [
                {
                    scope,
                    status: "known",
                    boundedBy: [windowId],
                    runway: { status: "exhausted_now", limitingWindowId: windowId }
                }
            ]
        }
    });
}

test("omitted lanes remain scheduled across selective reads, restart and generation merge", () => {
    const entry = exhaustedProvider("agy", "gemini", "gemini_weekly");
    const candidate = { provider: "antigravity-gemini", model: "gemini-3-pro-high" };
    const intervals = { agy: 2 * MINUTE, claude: CLAUDE_INTERVAL };
    const poll = pollAfterRead([entry, RATE_LIMITED_CLAUDE, provider("codex")], intervals);
    const original = poll.persistenceSnapshot();
    assert.ok(poll.exclusion(candidate, NOW));

    const omittedAt = NOW + 2 * MINUTE;
    const omitted = poll.beginRead(omittedAt)!;
    assert.deepEqual(omitted.plan.providers, ["agy", "codex"]);
    omitted.accept(report([provider("codex")], new Date(omittedAt).toISOString()), omittedAt);
    assert.equal(poll.exclusion(candidate, omittedAt), null);
    assert.equal(
        poll.report?.providers.some((row) => row.provider === "agy"),
        false
    );

    const restarted = fixturePoll(intervals);
    const restored = mergeQuotaPollPersistence(original, poll.persistenceSnapshot());
    assert.ok(restarted.restore(restored));
    assert.equal(restarted.exclusion(candidate, omittedAt), null);
    const waitingAt = omittedAt + MINUTE;
    const waiting = restarted.beginRead(waitingAt)!;
    assert.deepEqual(waiting.plan.providers, ["codex"]);
    assert.ok(waiting.plan.deferred.has("agy"));
    waiting.accept(report([provider("codex")], new Date(waitingAt).toISOString()), waitingAt);
    assert.equal(restarted.persistenceSnapshot().readAt.agy, omittedAt);

    const retryAt = omittedAt + 2 * MINUTE;
    const retry = restarted.beginRead(retryAt)!;
    assert.ok(retry.plan.providers?.includes("agy"));
    retry.accept(report([provider("codex")], new Date(retryAt).toISOString()), retryAt);
    assert.equal(restarted.persistenceSnapshot().readAt.agy, retryAt);
    assert.deepEqual(planAt(restarted, retryAt + MINUTE)?.providers, ["codex"]);

    const recoveredAt = retryAt + 2 * MINUTE;
    const recovered = restarted.beginRead(recoveredAt)!;
    assert.ok(recovered.plan.providers?.includes("agy"));
    recovered.accept(report([entry, provider("codex")], new Date(recoveredAt).toISOString()), recoveredAt);
    assert.ok(restarted.exclusion(candidate, recoveredAt));
});

test("an empty report does not bypass the last attempted read interval", () => {
    const poll = pollAfterRead([provider("claude")]);
    const omittedAt = NOW + CLAUDE_INTERVAL;
    poll.beginRead(omittedAt)!.accept(report([], new Date(omittedAt).toISOString()), omittedAt);
    assert.deepEqual(poll.report?.providers, []);
    const restarted = fixturePoll();
    assert.ok(restarted.restore(poll.persistenceSnapshot()));
    assert.equal(planAt(restarted, omittedAt + MINUTE), null);
    assert.deepEqual(planAt(restarted, omittedAt + CLAUDE_INTERVAL), FULL_READ);
});

test("authoritative exhaustion excludes only the matching route and expires at the vendor deadline", () => {
    const reset = new Date(NOW + 88 * 60 * MINUTE).toISOString();
    const poll = pollAfterRead([exhaustedProvider("agy", "gemini", "gemini_weekly", reset)]);
    const gemini = { provider: "antigravity-gemini", model: "gemini-3-pro-high" };
    const claudeGpt = { provider: "antigravity-claude-gpt", model: "claude-opus-5-5-high" };
    assert.equal(poll.exclusion(gemini, NOW)?.resetsAt, reset);
    assert.equal(poll.exclusion(claudeGpt, NOW), null);
    assert.equal(poll.exclusion(gemini, Date.parse(reset) - 1)?.source, "quota-axi");
    assert.equal(poll.exclusion(gemini, Date.parse(reset)), null);
});

/**
The Copilot row quota-axi publishes: monthly windows with no effective
availability, because quota-axi leaves their relationship unresolved.
*/
function copilotProvider(premiumRemaining: number, reset: string): QuotaProvider {
    const window = (id: string, remaining: number) =>
        ({
            id,
            label: id,
            kind: "monthly",
            percentUsed: 100 - remaining,
            percentRemaining: remaining,
            resetsAt: reset
        }) as QuotaProvider["windows"][number];
    return provider("copilot", {
        accountKeys: ["default"],
        windows: [window("chat", 100), window("completions", 100), window("premium_interactions", premiumRemaining)],
        quotaSemantics: { status: "unknown", effectiveAvailability: [], unresolvedWindowIds: ["chat", "completions", "premium_interactions"] }
    });
}

test("an exhausted Copilot premium-request allowance excludes Copilot until a read shows requests again", () => {
    const reset = new Date(NOW + 20 * 86_400_000).toISOString();
    const candidate = { provider: "copilot", model: "claude-sonnet-5-5" };
    const poll = pollAfterRead([copilotProvider(0, reset)]);
    const exclusion = poll.exclusion(candidate, NOW);
    assert.equal(exclusion?.limitingWindowId, "premium_interactions");
    assert.equal(exclusion?.resetsAt, reset);

    const recoveredAt = NOW + 5 * MINUTE;
    poll.beginRead(recoveredAt)!.accept(report([copilotProvider(12, reset)], new Date(recoveredAt).toISOString()), recoveredAt);
    assert.equal(poll.exclusion(candidate, recoveredAt), null);
});

test("a failed quota read preserves a known deadline and a newer valid recovery releases it", () => {
    const candidate = { provider: "claude", model: "claude-opus-4-7" };
    const poll = pollAfterRead([exhaustedProvider("claude")]);
    // Claude is read again only once its read interval has passed; the refused
    // read that follows keeps the deadline the last good reading proved.
    const failedAt = NOW + CLAUDE_INTERVAL;
    poll.beginRead(failedAt)!.accept(report([RATE_LIMITED_CLAUDE], new Date(failedAt).toISOString()), failedAt);
    assert.ok(poll.exclusion(candidate, failedAt));
    const restarted = fixturePoll();
    assert.equal(restarted.restore(poll.persistenceSnapshot()), true);
    assert.ok(restarted.exclusion(candidate, failedAt));
    const recoveredAt = Date.parse("2026-11-15T17:38:16.000Z");
    restarted.beginRead(recoveredAt)!.accept(
        report(
            [
                provider("claude", {
                    ...CLAUDE_SOURCE,
                    windows: [
                        {
                            id: "weekly",
                            label: "Weekly",
                            kind: "weekly",
                            percentRemaining: 50
                        }
                    ],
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
                })
            ],
            new Date(recoveredAt).toISOString()
        ),
        recoveredAt
    );
    assert.equal(restarted.exclusion(candidate, recoveredAt), null);
});

test("model scope, ambiguous accounts and untrusted windows cannot exclude unrelated allocations", () => {
    const opus = { provider: "claude", model: "claude-opus-4-7" };
    const sonnet = { provider: "claude", model: "claude-sonnet-4-6" };
    const entry = exhaustedProvider("claude", "model:opus", "model:opus");
    const poll = pollAfterRead([entry]);
    assert.ok(poll.exclusion(opus, NOW));
    assert.ok(poll.exclusion({ provider: "claude", model: "opus" }, NOW));
    assert.equal(poll.exclusion(sonnet, NOW), null);
    assert.equal(poll.exclusion({ provider: "claude", model: "sonnet" }, NOW), null);
    const ambiguous = pollAfterRead([
        { ...entry, accountKey: "profile:a", accountKeys: ["profile:a"] },
        { ...entry, accountKey: "profile:b", accountKeys: ["profile:b"] }
    ]);
    assert.equal(ambiguous.exclusion(opus, NOW), null);
    const untrusted = pollAfterRead([
        {
            ...entry,
            state: {
                status: "fresh",
                stale: false,
                untrustedWindowIds: ["model:opus"]
            }
        }
    ]);
    assert.equal(untrusted.exclusion(opus, NOW), null);
    const codex = pollAfterRead([{ ...exhaustedProvider("codex"), accountKeys: ["openai-codex"] }]);
    assert.equal(codex.exclusion({ provider: "codex", model: "gpt-6-luna" }, NOW), null);
});

test("an older generation cannot overwrite newer per-provider quota evidence", () => {
    const stale = pollAfterRead([provider("claude"), provider("codex")]);
    const current = pollAfterRead([provider("claude"), provider("codex")], {});
    const newAt = NOW + MINUTE;
    current.beginRead(newAt)!.accept(report([exhaustedProvider("claude"), provider("codex")], new Date(newAt).toISOString()), newAt);
    const laterAt = NOW + 2 * MINUTE;
    stale.beginRead(laterAt)!.accept(report([provider("codex")], new Date(laterAt).toISOString()), laterAt);
    const merged = fixturePoll();
    const mergedPersistence = mergeQuotaPollPersistence(current.persistenceSnapshot(), stale.persistenceSnapshot());
    assert.ok(merged.restore(mergedPersistence));
    assert.ok(merged.exclusion({ provider: "claude", model: "claude-opus-4-7" }, laterAt));
    assert.equal(merged.persistenceSnapshot().readAt.claude, newAt);
    assert.equal(merged.persistenceSnapshot().readAt.codex, laterAt);
});

test("installed quota-axi interprets each Antigravity pool independently and Router consumes its verdict", async () => {
    // Exercise the installed, patched interpreter rather than a hand-written
    // effectiveAvailability fixture: the regression was in the vendor adapter.
    const interpreterUrl = new URL("interpretation.js", import.meta.resolve("quota-axi"));
    const { withQuotaSemantics } = (await import(interpreterUrl.href)) as {
        withQuotaSemantics: (entry: QuotaProvider, generatedAt: string) => QuotaProvider;
    };
    const resetsAt = new Date(NOW + 86_400_000).toISOString();
    const interpreted = withQuotaSemantics(
        provider("agy", {
            accountKeys: ["default"],
            windows: [
                {
                    id: "gemini_weekly",
                    label: "Gemini",
                    kind: "weekly",
                    percentUsed: 25,
                    percentRemaining: 75,
                    resetsAt
                },
                {
                    id: "claude_gpt_weekly",
                    label: "Claude/GPT",
                    kind: "weekly",
                    percentUsed: 100,
                    percentRemaining: 0,
                    resetsAt
                }
            ]
        }),
        new Date(NOW).toISOString()
    );
    const claudeGptScope = interpreted.quotaSemantics?.effectiveAvailability.find(({ scope }) => scope === "claude_gpt");
    assert.equal(claudeGptScope?.runway?.status, "exhausted_now");
    assert.equal(claudeGptScope?.runway?.limitingWindowId, "claude_gpt_weekly");
    const poll = pollAfterRead([interpreted]);
    assert.equal(poll.exclusion({ provider: "antigravity-claude-gpt", model: "claude-opus-5-5-high" }, NOW)?.resetsAt, resetsAt);
    assert.equal(poll.exclusion({ provider: "antigravity-gemini", model: "gemini-3.8-flash-high" }, NOW), null);
});

test("Codex quota evidence binds the native OAuth account and credential generation without exposing audit identities", () => {
    const first = { accountId: "fixture-account-a", generation: "a".repeat(64) };
    const second = { accountId: "fixture-account-b", generation: "b".repeat(64) };
    let current: typeof first | null = first;
    const poll = new QuotaPoll({ credentials: { codex: () => current } });
    const candidate = { provider: "codex", model: "gpt-6-luna" };
    const entry = {
        ...exhaustedProvider("codex"),
        source: "oauth" as const,
        accountKeys: ["codex-home"],
        account: { accountId: first.accountId, email: "fixture@example.test" },
        attempts: [{ source: "oauth", status: "success" }]
    } as QuotaProvider;
    poll.beginRead(NOW)!.accept(report([entry]), NOW);
    assert.ok(poll.exclusion(candidate, NOW));
    const snapshot = poll.persistenceSnapshot();
    assert.equal(snapshot.credentialGenerations?.codex, first.generation);
    const serialized = JSON.stringify(snapshot);
    assert.doesNotMatch(serialized, /fixture-account-a|fixture@example.test|"attempts"/u);
    assert.equal(JSON.stringify(poll.report).includes(first.generation), false);

    const restored = new QuotaPoll({ credentials: { codex: () => current } });
    assert.ok(restored.restore(snapshot));
    assert.ok(restored.exclusion(candidate, NOW));
    current = { ...first, generation: "c".repeat(64) };
    assert.equal(restored.exclusion(candidate, NOW), null, "same-account token rotation invalidates evidence");
    current = second;
    assert.equal(poll.exclusion(candidate, NOW), null, "account switch invalidates before the next poll");

    const later = NOW + MINUTE;
    // The poll captured the credential before the read; a credential that
    // rotates while the read runs answers about the credential it replaced.
    const rotating = poll.beginRead(later)!;
    current = { ...second, generation: "d".repeat(64) };
    rotating.accept(report([entry], new Date(later).toISOString()), later);
    assert.equal(poll.exclusion(candidate, later), null, "credential changed during collection");
    assert.equal(poll.persistenceSnapshot().credentialGenerations?.codex, undefined);
    current = second;
    poll.beginRead(later)!.accept(report([entry], new Date(later).toISOString()), later);
    assert.equal(poll.exclusion(candidate, later), null, "collector account differs from native account");
    const other = { ...entry, account: { accountId: second.accountId } };
    poll.beginRead(later)!.accept(report([{ ...other, source: "cli-rpc" }], new Date(later).toISOString()), later);
    assert.equal(poll.exclusion(candidate, later), null, "CLI fallback is not the native OAuth source");
    poll.beginRead(later)!.accept(report([other], new Date(later).toISOString()), later);
    assert.ok(poll.exclusion(candidate, later));
    const { credentialGenerations: _generations, ...legacy } = poll.persistenceSnapshot();
    assert.ok(restored.restore(legacy));
    assert.equal(restored.exclusion(candidate, later), null, "legacy evidence has no credential binding");
    current = null;
    assert.equal(poll.exclusion(candidate, later), null, "sign-out removes authoritative evidence");
});

test("Codex failed reads retain only bound evidence and cross-generation merges do not resurrect invalidations", () => {
    const first = { accountId: "fixture-a", generation: "a".repeat(64) };
    const second = { accountId: "fixture-b", generation: "b".repeat(64) };
    let current = first;
    const candidate = { provider: "codex", model: "gpt-6-luna" };
    const poll = new QuotaPoll({ credentials: { codex: () => current } });
    const entry = {
        ...exhaustedProvider("codex"),
        source: "oauth" as const,
        accountKeys: ["codex-home"],
        account: { accountId: first.accountId }
    };
    poll.beginRead(NOW)!.accept(report([entry]), NOW);
    const original = poll.persistenceSnapshot();
    const failed = provider("codex", {
        accountKeys: ["codex-home"],
        state: { status: "rate_limited", stale: false }
    });
    const later = NOW + MINUTE;
    poll.beginRead(later)!.accept(report([failed], new Date(later).toISOString()), later);
    assert.ok(poll.exclusion(candidate, later));
    current = second;
    poll.beginRead(later + MINUTE)!.accept(report([failed], new Date(later + MINUTE).toISOString()), later + MINUTE);
    assert.equal(poll.exclusion(candidate, later + MINUTE), null);
    const merged = new QuotaPoll({ credentials: { codex: () => current } });
    const mergedPersistence = mergeQuotaPollPersistence(poll.persistenceSnapshot(), original);
    assert.ok(merged.restore(mergedPersistence));
    assert.equal(merged.exclusion(candidate, later + MINUTE), null);
    assert.equal(merged.persistenceSnapshot().credentialGenerations?.codex, undefined);
});

test("a newer ambiguous or absent quota lane cannot resurrect discarded evidence from a retiring worker", () => {
    const candidate = { provider: "claude", model: "claude-opus-4-7" };
    const original = pollAfterRead([exhaustedProvider("claude"), provider("codex")]);
    assert.ok(original.exclusion(candidate, NOW));
    const next = fixturePoll({});
    assert.ok(next.restore(original.persistenceSnapshot()));
    const later = NOW + MINUTE;
    next.beginRead(later)!.accept(
        report([provider("claude", { accountKeys: ["unbound-profile"] }), provider("codex")], new Date(later).toISOString()),
        later
    );
    const merged = fixturePoll();
    const mergedPersistence = mergeQuotaPollPersistence(next.persistenceSnapshot(), original.persistenceSnapshot());
    assert.ok(merged.restore(mergedPersistence));
    assert.equal(merged.exclusion(candidate, later), null);
    const missing = fixturePoll({});
    assert.ok(missing.restore(original.persistenceSnapshot()));
    missing.beginRead(later)!.accept(report([provider("codex")], new Date(later).toISOString()), later);
    const revertedPersistence = mergeQuotaPollPersistence(original.persistenceSnapshot(), missing.persistenceSnapshot());
    assert.ok(merged.restore(revertedPersistence));
    assert.equal(merged.exclusion(candidate, later), null);
    assert.equal(
        merged.report?.providers.some((row) => row.provider === "claude"),
        false
    );
});

test("native Codex credential generation changes on file rotation and refuses alternate or missing files", () => {
    const root = createShortTemporaryDirectory("adcq-", DAEMON_SOCKET_RESERVED_BYTES);
    const file = path.join(root, "auth.json");
    const environment = { CODEX_HOME: root };
    try {
        assert.equal(readCodexQuotaCredential(environment), null);
        const writeCredential = (accessToken: string) =>
            writeFileSync(
                file,
                JSON.stringify({
                    tokens: { access_token: accessToken, account_id: "fixture-account" }
                }),
                { mode: 0o600 }
            );
        writeCredential("fixture-token-a");
        const first = readCodexQuotaCredential(environment);
        assert.ok(first);
        assert.equal(first.accountId, "fixture-account");
        assert.match(first.generation, /^[a-f0-9]{64}$/u);
        assert.deepEqual(readCodexQuotaCredential(environment), first);
        writeCredential("fixture-token-b");
        const rotated = readCodexQuotaCredential(environment);
        assert.ok(rotated);
        assert.notEqual(rotated.generation, first.generation);
        assert.equal(
            readCodexQuotaCredential({
                ...environment,
                CODEX_ROUTER_AUTH_FILE: path.join(root, "other.json")
            }),
            null
        );
        rmSync(file);
        assert.equal(readCodexQuotaCredential(environment), null);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("Claude exact collector token binding accepts qualified sources and rejects fallback lanes", () => {
    const environment = { CLAUDE_CODE_OAUTH_TOKEN: "fixture-subscription-a", AUTODEV_DISABLE_KEYCHAIN: "1" };
    const first = claudeCollectorCredential(environment);
    assert.ok(first);
    assert.deepEqual(readClaudeQuotaCredential(environment), first);
    assert.equal(first.accountId, null);
    const second = claudeCollectorCredential({ ...environment, CLAUDE_CODE_OAUTH_TOKEN: "fixture-subscription-b" });
    assert.ok(second);
    assert.notEqual(first.generation, second.generation);
    assert.equal(claudeCollectorCredential({ ...environment, ANTHROPIC_API_KEY: "alternative" }), null);
    assert.equal(claudeCollectorCredential({ ...environment, ANTHROPIC_BASE_URL: "https://fixture.invalid" }), null);
    assert.equal(claudeCollectorCredential({}), null);

    const entry = exhaustedProvider("claude");
    const native = {
        ...entry,
        source: "cli" as const,
        attempts: [
            { source: "env", status: "failed" as const },
            { source: "claude-native-inference", status: "success" as const }
        ]
    };
    assert.ok(isClaudeSubscriptionQuotaRead(entry));
    assert.ok(isClaudeSubscriptionQuotaRead(native));
    const candidate = { provider: "claude", model: "claude-opus-4-7" };
    let current: typeof first | null = first;
    // The real capture path reads the exact child environment. The injected
    // reader models live keychain rotation without reading host credentials.
    const poll = new QuotaPoll({ intervals: {}, credentials: { claude: () => current } });
    poll.beginRead(NOW)!.accept(report([native]), NOW);
    assert.ok(poll.exclusion(candidate, NOW));
    const saved = poll.persistenceSnapshot();
    assert.equal(saved.credentialGenerations?.claude, first.generation);
    assert.doesNotMatch(JSON.stringify(saved), /fixture-subscription|claude-native-inference|"attempts"/u);
    const restored = new QuotaPoll({ credentials: { claude: () => current } });
    assert.ok(restored.restore(saved));
    assert.ok(restored.exclusion(candidate, NOW));

    const later = NOW + MINUTE;
    const rotating = poll.beginRead(later)!;
    current = second;
    rotating.accept(report([native], new Date(later).toISOString()), later);
    assert.equal(poll.exclusion(candidate, later), null);
    assert.equal(restored.exclusion(candidate, later), null);

    for (const rejected of [
        { ...entry, attempts: [{ source: "oauth-file", status: "success" as const }] },
        { ...native, attempts: [{ source: "claude-native-inference", status: "success" as const }] },
        { ...native, accountKeys: ["default", "other-profile"] },
        { ...entry, attempts: [] }
    ]) {
        poll.beginRead(later)!.accept(report([rejected], new Date(later).toISOString()), later);
        assert.equal(poll.exclusion(candidate, later), null);
    }
    poll.beginRead(later)!.accept(report([native], new Date(later).toISOString()), later);
    assert.ok(poll.exclusion(candidate, later));
    current = null;
    assert.equal(poll.exclusion(candidate, later), null);
});

test("Claude without a captured collector credential is display-only", () => {
    const poll = new QuotaPoll();
    poll.beginRead(NOW)!.accept(report([exhaustedProvider("claude")]), NOW);
    assert.equal(poll.report?.providers[0]?.provider, "claude");
    assert.equal(poll.exclusion({ provider: "claude", model: "claude-opus-4-7" }, NOW), null);
    assert.equal(poll.persistenceSnapshot().credentialGenerations?.claude, undefined);
});

test("production Claude poll captures the actual collector environment, not a subsequent credential lookup", () => {
    const name = "CLAUDE_CODE_OAUTH_TOKEN";
    const original = process.env[name];
    const disableKeychain = process.env.AUTODEV_DISABLE_KEYCHAIN;
    const conflictingNames = [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_CUSTOM_HEADERS",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY"
    ];
    const saved = new Map(conflictingNames.map((key) => [key, process.env[key]]));
    try {
        process.env.AUTODEV_DISABLE_KEYCHAIN = "1";
        for (const key of conflictingNames) delete process.env[key];
        process.env[name] = "fixture-collector-a";
        const poll = new QuotaPoll({ intervals: {} });
        const candidate = { provider: "claude", model: "claude-opus-4-7" };
        const entry = exhaustedProvider("claude");
        const before = poll.beginRead(NOW, { ...process.env })!;
        process.env[name] = "fixture-collector-b";
        before.accept(report([entry]), NOW);
        assert.equal(poll.exclusion(candidate, NOW), null);
        const next = poll.beginRead(NOW, { ...process.env })!;
        next.accept(report([entry]), NOW);
        assert.ok(poll.exclusion(candidate, NOW));
        assert.equal(poll.persistenceSnapshot().credentialGenerations?.claude, claudeCollectorCredential(process.env)?.generation);
        process.env[name] = "fixture-collector-c";
        assert.equal(poll.exclusion(candidate, NOW), null);
    } finally {
        if (original === undefined) delete process.env[name];
        else process.env[name] = original;
        if (disableKeychain === undefined) delete process.env.AUTODEV_DISABLE_KEYCHAIN;
        else process.env.AUTODEV_DISABLE_KEYCHAIN = disableKeychain;
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

test("MiniMax collector accounts are display-only until the managed mcode credential can be qualified", () => {
    const candidate = { provider: "minimax", model: "MiniMax-M3" };
    const entry = {
        ...exhaustedProvider("minimax", "model:general", "general-weekly"),
        source: "api" as const,
        accountKeys: ["default"],
        attempts: [{ source: "env:MINIMAX_API_KEY", status: "success" as const }]
    };
    const poll = new QuotaPoll({
        intervals: {},
        credentials: {
            minimax: () => assert.fail("an injected reader cannot qualify the unsupported mcode source")
        }
    });
    for (const source of ["env:MINIMAX_API_KEY", "minimax:config.json", "pi:minimax"]) {
        poll.beginRead(NOW)!.accept(report([{ ...entry, attempts: [{ source, status: "success" }] }]), NOW);
        assert.equal(poll.exclusion(candidate, NOW), null);
        assert.deepEqual(poll.report?.providers[0]?.windows, entry.windows);
        assert.deepEqual(poll.report?.providers[0]?.quotaSemantics, entry.quotaSemantics);
        assert.equal(poll.persistenceSnapshot().routingEvidence?.minimax, undefined);
    }
    const previous = {
        report: report([entry]),
        readAt: { minimax: NOW },
        routingEvidence: { minimax: [{ entry, observedAt: NOW }] }
    };
    const restored = new QuotaPoll();
    for (const snapshot of [previous, { ...previous, credentialGenerations: { minimax: "a".repeat(64) } }]) {
        assert.ok(restored.restore(snapshot));
        assert.equal(restored.exclusion(candidate, NOW), null);
        assert.equal(restored.persistenceSnapshot().routingEvidence?.minimax, undefined);
        assert.equal(restored.persistenceSnapshot().credentialGenerations?.minimax, undefined);
        assert.equal(restored.report?.providers[0]?.provider, "minimax");
        const merged = mergeQuotaPollPersistence(poll.persistenceSnapshot(), snapshot);
        assert.ok(restored.restore(merged));
        assert.equal(restored.exclusion(candidate, NOW), null);
        assert.deepEqual(restored.report?.providers[0]?.windows, entry.windows);
    }
    const retryAt = NOW + 5 * MINUTE;
    poll.beginRead(NOW)!.accept(
        report([{ ...entry, state: { status: "rate_limited", stale: false, retryAfter: new Date(retryAt).toISOString() } }]),
        NOW
    );
    assert.equal(poll.beginRead(retryAt - 1), null);
    assert.ok(poll.beginRead(retryAt));
});
