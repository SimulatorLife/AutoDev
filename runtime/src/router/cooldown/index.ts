import { type ControlApiProviderCooldown, isRecord, type ProviderRole, SIGN_IN_REQUIRED_FAILURE_CLASS } from "@simulatorlife/autodev-core";
import { isHardLimitClass, normalizeResetsAt } from "@simulatorlife/autodev-runtime/shared/provider-limits";

export type CooldownKind = "config" | "probe" | "hard" | "transient";

/**
A cooldown deadline must be an epoch in the same representable range as the
canonical timestamp returned by the Router's control API.
*/
export function isRepresentableCooldownDeadline(value: number): boolean {
    return Number.isFinite(new Date(value).getTime());
}

export interface CooldownEntry {
    until: number;
    kind: CooldownKind;
    failureClass: string | null;
    resetsAt: string | null;
    since: number;
    /**
  Set when the cooldown covers one model rather than the whole provider.
  */
    model?: string;
    /**
  The provider's own explanation, for failures only the user can fix.
  */
    detail?: string | null;
}

export interface CooldownSyncSnapshot {
    cooldowns: Record<string, CooldownEntry>;
    modelCooldowns: Record<string, CooldownEntry>;
    probeCooldowns: Record<string, CooldownEntry>;
    failureStreaks: Record<string, number>;
    probeStreaks: Record<string, number>;
}

export interface CooldownSyncMapDelta<T> {
    upsert: Record<string, T>;
    remove: string[];
}

export interface CooldownSyncDelta {
    cooldowns: CooldownSyncMapDelta<CooldownEntry>;
    modelCooldowns: CooldownSyncMapDelta<CooldownEntry>;
    probeCooldowns: CooldownSyncMapDelta<CooldownEntry>;
    failureStreaks: CooldownSyncMapDelta<number>;
    probeStreaks: CooldownSyncMapDelta<number>;
}

export interface CooldownResult {
    provider: string;
    kind: CooldownKind;
    streak: number;
    durationMs: number;
    cooldownUntil: number;
    resetsAt: string | null;
}

export interface CooldownOptions {
    now?: number;
    failureClass?: string | null;
    resetsAt?: string | null;
    structured?: boolean;
    /**
  The model that failed; an exact model refusal cools down only it.
  */
    model?: string | null;
    detail?: string | null;
}

export interface CooldownSummary {
    provider: string;
    model: string | null;
    state: "disabled" | "available" | CooldownKind;
    failureClass: string | null;
    resetsAt: string | null;
    retryAfterMs: number;
    detail: string | null;
}

export interface PersistedCooldownEntry {
    provider: string;
    until: number;
    kind: CooldownKind;
    failureClass: string | null;
    resetsAt: string | null;
    since: number;
    model?: string;
    detail?: string | null;
}

export interface CooldownConfig {
    providerCooldownMs: number;
    providerCooldownMaxMs: number;
    /**
  The floor of the hard ladder a limit with no stated reset climbs.
  */
    hardCooldownMs: number;
    /**
  The ceiling of that same ladder. It bounds only a limit that carried no
  reset of its own: a provider that stated a reset is held to exactly that
  reset, which no router-chosen ceiling may shorten.
  */
    hardCooldownMaxMs: number;
    probeCooldownMs: number;
    probeCooldownMaxMs: number;
}

export interface CooldownRuntime {
    isProviderEnabled?: (provider: string, role: ProviderRole) => boolean;
    isKnownProvider?: (provider: string) => boolean;
    lastFailureClass?: (provider: string) => string | null;
}

export const PROBE_FAILURE_CLASS = "probe_unavailable";

/**
The number a duration environment variable names, or NaN when it names none.
An unset or empty variable names no duration, so the caller's default applies.
*/
function durationValue(value: string | undefined): number {
    if (!value) return NaN;
    return Number(value);
}

function positiveDuration(value: string | undefined, fallback: number): number {
    const parsed = durationValue(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const providerCooldownMs = positiveDuration(process.env.CODEX_ROUTER_PROVIDER_COOLDOWN_MS, 30_000);
const providerCooldownMaxMs = Math.max(providerCooldownMs, positiveDuration(process.env.CODEX_ROUTER_PROVIDER_COOLDOWN_MAX_MS, 600_000));
// The hard ladder: the floor it starts at and the ceiling it stops at. It is
// the policy for a hard limit that named no reset, because a provider that
// named one has already told the router when it may be asked again.
const hardCooldownMs = positiveDuration(process.env.CODEX_ROUTER_HARD_COOLDOWN_MS, 900_000);
const hardCooldownMaxMs = Math.max(hardCooldownMs, positiveDuration(process.env.CODEX_ROUTER_HARD_COOLDOWN_MAX_MS, 21_600_000));
const probeCooldownMs = positiveDuration(process.env.CODEX_ROUTER_PROBE_COOLDOWN_MS, 5000);
const probeCooldownMaxMs = Math.max(probeCooldownMs, positiveDuration(process.env.CODEX_ROUTER_PROBE_COOLDOWN_MAX_MS, 30_000));

export const COOLDOWN_CONFIG: Readonly<CooldownConfig> = Object.freeze({
    providerCooldownMs,
    providerCooldownMaxMs,
    hardCooldownMs,
    hardCooldownMaxMs,
    probeCooldownMs,
    probeCooldownMaxMs
});

export function emptyCooldownSyncSnapshot(): CooldownSyncSnapshot {
    return {
        cooldowns: {},
        modelCooldowns: {},
        probeCooldowns: {},
        failureStreaks: {},
        probeStreaks: {}
    };
}

function isSyncMapValueEqual<T>(left: T, right: T): boolean {
    if (Object.is(left, right)) return true;
    if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false;
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    return leftKeys.length === Object.keys(rightRecord).length && leftKeys.every((key) => Object.is(leftRecord[key], rightRecord[key]));
}

function syncMapDelta<T>(previous: Record<string, T>, next: Record<string, T>): CooldownSyncMapDelta<T> {
    const upsert: Record<string, T> = {};
    const remove: string[] = [];
    for (const key of Object.keys(previous)) {
        if (!Object.hasOwn(next, key)) remove.push(key);
    }
    for (const [key, value] of Object.entries(next)) {
        if (!Object.hasOwn(previous, key) || !isSyncMapValueEqual(previous[key], value)) upsert[key] = value;
    }
    return { upsert, remove };
}

function cooldownSyncDelta(previous: CooldownSyncSnapshot, next: CooldownSyncSnapshot): CooldownSyncDelta {
    return {
        cooldowns: syncMapDelta(previous.cooldowns, next.cooldowns),
        modelCooldowns: syncMapDelta(previous.modelCooldowns, next.modelCooldowns),
        probeCooldowns: syncMapDelta(previous.probeCooldowns, next.probeCooldowns),
        failureStreaks: syncMapDelta(previous.failureStreaks, next.failureStreaks),
        probeStreaks: syncMapDelta(previous.probeStreaks, next.probeStreaks)
    };
}

function hasCooldownSyncChanges(delta: CooldownSyncDelta): boolean {
    return Object.values(delta).some(({ upsert, remove }) => Object.keys(upsert).length > 0 || remove.length > 0);
}

export class ProviderCooldowns {
    private readonly cooldowns = new Map<string, CooldownEntry>();
    private readonly modelCooldowns = new Map<string, CooldownEntry>();
    private readonly probeCooldowns = new Map<string, CooldownEntry>();
    private readonly failureStreaks = new Map<string, number>();
    private readonly probeStreaks = new Map<string, number>();
    // One revision owner for admission fences and shared-state compare-and-set.
    // Retain only current evidence scopes or scopes held by admitted turns.
    private readonly scopes = new Map<string, { revision: number; references: number }>();
    private scopeRevision = 0;
    private runtime: CooldownRuntime;
    private isApplyingRemoteSync = false;
    private lastMutationSnapshot = emptyCooldownSyncSnapshot();
    private mutationListener: ((delta: CooldownSyncDelta) => void) | null = null;

    readonly config: Readonly<CooldownConfig>;

    constructor(config: Readonly<CooldownConfig> = COOLDOWN_CONFIG, ...[runtime]: [CooldownRuntime?]) {
        this.config = config;
        this.runtime = runtime ?? {};
    }

    private emitMutation(): void {
        const current = this.snapshotSyncState();
        const delta = cooldownSyncDelta(this.lastMutationSnapshot, current);
        this.lastMutationSnapshot = current;
        this.pruneScopes();
        if (!this.isApplyingRemoteSync && hasCooldownSyncChanges(delta)) {
            this.mutationListener?.(delta);
        }
    }

    private hasActiveHold(provider: string, key: string, now: number): boolean {
        return (
            (this.cooldowns.get(provider)?.until ?? 0) > now ||
            (this.modelCooldowns.get(key)?.until ?? 0) > now ||
            (this.probeCooldowns.get(provider)?.until ?? 0) > now
        );
    }

    private hasScopeEvidence(key: string): boolean {
        return (
            this.cooldowns.has(key) ||
            this.modelCooldowns.has(key) ||
            this.probeCooldowns.has(key) ||
            this.failureStreaks.has(key) ||
            this.probeStreaks.has(key)
        );
    }

    private pruneScopes(): void {
        for (const [key, scope] of this.scopes) {
            if (scope.references === 0 && !this.hasScopeEvidence(key)) this.scopes.delete(key);
        }
    }

    private invalidateScope(key: string): void {
        const scope = this.scopes.get(key) ?? { revision: 0, references: 0 };
        scope.revision = ++this.scopeRevision;
        this.scopes.set(key, scope);
    }

    private retainScope(key: string): { current: () => boolean; release: () => void } {
        const scope = this.scopes.get(key) ?? { revision: 0, references: 0 };
        this.scopes.set(key, scope);
        scope.references += 1;
        const revision = scope.revision;
        return {
            current: () => scope.revision === revision,
            release: () => {
                scope.references -= 1;
                if (scope.references === 0 && !this.hasScopeEvidence(key)) this.scopes.delete(key);
            }
        };
    }

    private invalidateChangedScopes(before: CooldownSyncSnapshot, observedScopes: readonly string[]): void {
        const delta = cooldownSyncDelta(before, this.lastMutationSnapshot);
        const keys = new Set(observedScopes);
        for (const { upsert, remove } of Object.values(delta)) {
            for (const key of [...Object.keys(upsert), ...remove]) keys.add(key);
        }
        for (const key of keys) this.invalidateScope(key);
        this.pruneScopes();
    }

    /**
  Count one more configuration failure of a provider or of one exact model, and
  how long that holds it: twice as long each time, up to the maximum.
  */
    private extendConfigStreak(scope: string): { readonly streak: number; readonly durationMs: number } {
        const streak = (this.failureStreaks.get(scope) ?? 0) + 1;
        this.failureStreaks.set(scope, streak);
        return { streak, durationMs: Math.min(this.config.providerCooldownMaxMs, this.config.providerCooldownMs * 2 ** (streak - 1)) };
    }

    private restoreProviderTracks(snapshot: Partial<Pick<CooldownSyncSnapshot, "cooldowns" | "probeCooldowns">>): void {
        const requestEntries = Object.entries(snapshot.cooldowns ?? {});
        for (const [provider, entry] of requestEntries) {
            if (!entry || typeof entry.until !== "number") continue;
            // Normalize the earlier in-memory snapshot shape, where
            // probe-only evidence occupied the request cooldown track.
            const track = entry.kind === "probe" ? this.probeCooldowns : this.cooldowns;
            track.set(provider, { ...entry });
        }
        const probeEntries = Object.entries(snapshot.probeCooldowns ?? {});
        for (const [provider, entry] of probeEntries) {
            if (entry?.kind !== "probe" || typeof entry.until !== "number") continue;
            this.probeCooldowns.set(provider, retainCooldownDeadline(this.probeCooldowns.get(provider), { ...entry }));
        }
    }

    setRuntime(runtime: CooldownRuntime): void {
        this.runtime = runtime;
    }

    setMutationListener(listener: ((delta: CooldownSyncDelta) => void) | null): void {
        this.mutationListener = listener;
        this.lastMutationSnapshot = this.snapshotSyncState();
    }

    snapshotSyncState(): CooldownSyncSnapshot {
        return {
            cooldowns: Object.fromEntries(Array.from(this.cooldowns, ([key, value]) => [key, { ...value }] as const)),
            modelCooldowns: Object.fromEntries(Array.from(this.modelCooldowns, ([key, value]) => [key, { ...value }] as const)),
            probeCooldowns: Object.fromEntries(Array.from(this.probeCooldowns, ([key, value]) => [key, { ...value }] as const)),
            failureStreaks: Object.fromEntries(this.failureStreaks),
            probeStreaks: Object.fromEntries(this.probeStreaks)
        };
    }

    /**
    Current evidence revisions only; no tombstones or durable epoch.
    */
    snapshotScopeRevisions(): Record<string, number> {
        this.pruneScopes();
        return Object.fromEntries(
            this.scopes
                .entries()
                .filter(([key]) => this.hasScopeEvidence(key))
                .map(([key, scope]) => [key, scope.revision])
        );
    }

    restoreSyncState(
        snapshot: {
            cooldowns?: Record<string, CooldownEntry>;
            modelCooldowns?: Record<string, CooldownEntry>;
            probeCooldowns?: Record<string, CooldownEntry>;
            failureStreaks?: Record<string, number>;
            probeStreaks?: Record<string, number>;
        },
        observedScopes: readonly string[] = []
    ): void {
        const before = this.snapshotSyncState();
        this.isApplyingRemoteSync = true;
        try {
            this.cooldowns.clear();
            this.modelCooldowns.clear();
            this.probeCooldowns.clear();
            this.failureStreaks.clear();
            this.probeStreaks.clear();
            this.restoreProviderTracks(snapshot);
            const modelCooldownEntries = Object.entries(snapshot.modelCooldowns ?? {});
            for (const [key, entry] of modelCooldownEntries) {
                if (entry && typeof entry.until === "number") {
                    this.modelCooldowns.set(key, { ...entry });
                }
            }
            const failureStreakEntries = Object.entries(snapshot.failureStreaks ?? {});
            for (const [provider, streak] of failureStreakEntries) {
                if (typeof streak === "number" && Number.isFinite(streak)) {
                    this.failureStreaks.set(provider, streak);
                }
            }
            const probeStreakEntries = Object.entries(snapshot.probeStreaks ?? {});
            for (const [provider, streak] of probeStreakEntries) {
                if (typeof streak === "number" && Number.isFinite(streak)) {
                    this.probeStreaks.set(provider, streak);
                }
            }
        } finally {
            this.isApplyingRemoteSync = false;
        }
        this.lastMutationSnapshot = this.snapshotSyncState();
        this.invalidateChangedScopes(before, observedScopes);
    }

    /**
  Resolve the provider-wide or exact-model cooldown.
  */
    get(provider: string, now = Date.now(), model: string | null = null): CooldownEntry | null {
        const providerEntry = liveEntry(this.cooldowns, provider, now);
        if (providerEntry) return providerEntry;
        const modelEntry = model === null ? null : liveEntry(this.modelCooldowns, modelKey(provider, model), now);
        return modelEntry ?? liveEntry(this.probeCooldowns, provider, now);
    }

    getModelCooldowns(provider: string, now = Date.now()): Record<string, CooldownEntry> {
        const prefix = modelKey(provider, "");
        const result: Record<string, CooldownEntry> = {};
        for (const key of Array.from(this.modelCooldowns.keys())) {
            if (!key.startsWith(prefix)) continue;
            const entry = liveEntry(this.modelCooldowns, key, now);
            if (!entry) continue;
            const model = entry.model ?? key.slice(prefix.length);
            result[model] = entry;
        }
        return result;
    }

    clearModel(provider: string, model: string): void {
        const key = modelKey(provider, model);
        const hadHold = this.modelCooldowns.delete(key);
        const hadStreak = this.failureStreaks.delete(key);
        if (!hadHold && !hadStreak) return;
        this.invalidateScope(key);
        this.emitMutation();
    }

    isCooling(provider: string, now = Date.now(), model: string | null = null): boolean {
        return this.get(provider, now, model) !== null;
    }

    failureStreak(provider: string): number {
        return this.failureStreaks.get(provider) ?? 0;
    }

    probeFailureStreak(provider: string): number {
        return this.probeStreaks.get(provider) ?? 0;
    }

    clear(provider: string): void {
        this.invalidateScope(provider);
        for (const key of this.scopes.keys()) if (key.startsWith(modelKey(provider, ""))) this.invalidateScope(key);
        this.cooldowns.delete(provider);
        this.probeCooldowns.delete(provider);
        for (const track of [this.modelCooldowns, this.failureStreaks]) {
            for (const key of track.keys()) if (key.startsWith(modelKey(provider, ""))) track.delete(key);
        }
        this.failureStreaks.delete(provider);
        this.probeStreaks.delete(provider);
        this.emitMutation();
    }

    clearAll(): void {
        for (const key of this.scopes.keys()) this.invalidateScope(key);
        this.cooldowns.clear();
        this.modelCooldowns.clear();
        this.probeCooldowns.clear();
        this.failureStreaks.clear();
        this.probeStreaks.clear();
        this.emitMutation();
    }

    /**
  Clear what a passing live probe disproves: the probe-failure streak and a
  provider cooldown that a failed probe set. A cooldown the provider declared
  (a quota, a rate limit) or that request failures set is evidence a probe
  cannot answer, so it stays until its deadline (or an explicit authoritative reset).
  A successful admitted request after expiry can reset the old failure ladder.
  */
    clearProbeFailures(provider: string): void {
        const hadStreak = this.probeStreaks.delete(provider);
        const hadCooldown = this.probeCooldowns.delete(provider);
        if (!hadStreak && !hadCooldown) return;
        this.invalidateScope(provider);
        this.emitMutation();
    }

    /**
    Capture only at exact eligible turn admission, settle through its owning
    reservation. Later route evidence invalidates this observation, even when
    a streak or cooldown is subsequently restored to the same numeric value.
    Never clear an active hold: an admitted turn cannot have proved recovery
    from a hold established after its admission (or on another account).
    */
    captureAdmittedSettlement(provider: string, model: string, now = Date.now()): (isSuccessful: boolean, settledAt?: number) => void {
        const key = modelKey(provider, model);
        if (this.hasActiveHold(provider, key, now)) {
            return () => {};
        }
        const providerScope = this.retainScope(provider);
        const modelScope = this.retainScope(key);
        let isSettled = false;
        return (isSuccessful, settledAt = Date.now()) => {
            if (isSettled) return;
            isSettled = true;
            try {
                if (!isSuccessful || !providerScope.current() || !modelScope.current() || this.hasActiveHold(provider, key, settledAt)) return;
                this.invalidateScope(provider);
                this.invalidateScope(key);
                this.cooldowns.delete(provider);
                this.modelCooldowns.delete(key);
                this.probeCooldowns.delete(provider);
                this.failureStreaks.delete(provider);
                this.failureStreaks.delete(key);
                this.probeStreaks.delete(provider);
                this.emitMutation();
            } finally {
                providerScope.release();
                modelScope.release();
            }
        };
    }

    cooldownProvider(
        provider: string,
        { now = Date.now(), failureClass = null, resetsAt = null, structured = false, model = null, detail = null }: CooldownOptions = {}
    ): CooldownResult {
        if (model !== null && (failureClass === "invalid_model" || failureClass === "model_unavailable")) {
            const key = modelKey(provider, model);
            this.invalidateScope(key);
            const { streak, durationMs } = this.extendConfigStreak(key);
            const until = now + durationMs;
            const entry: CooldownEntry = { until, kind: "config", failureClass, resetsAt: null, since: now, model, detail };
            const kept = retainCooldownDeadline(this.modelCooldowns.get(key), entry);
            this.modelCooldowns.set(key, kept);
            this.emitMutation();
            return {
                provider,
                kind: "config",
                streak,
                durationMs,
                cooldownUntil: kept.until,
                resetsAt: null
            };
        }
        this.invalidateScope(provider);
        const record = (
            kind: CooldownKind,
            durationMs: number,
            streak = 0,
            until = now + durationMs,
            resetAt: string | null = resetsAt
        ): CooldownResult => {
            const entry: CooldownEntry = {
                until,
                kind,
                failureClass,
                // The provider's stated reset, kept even when the cooldown itself is
                // transient. It is a fact the provider reported, not a scheduling
                // decision: `until` is when the router will actually retry, and the two
                // legitimately differ when an inferred limit names a window longer than
                // the ladder lets us sleep through. Discarding it here is what made a
                // quota saying "resets in 24m43s" surface as a bare "retry in 480s" --
                // a number derived from the failure streak that had no relationship to
                // the window the provider had just named.
                resetsAt: resetAt,
                since: now
            };
            const track = kind === "probe" ? this.probeCooldowns : this.cooldowns;
            const kept = retainCooldownDeadline(track.get(provider), entry);
            track.set(provider, kept);
            this.emitMutation();
            return {
                provider,
                kind,
                streak,
                durationMs: until - now,
                cooldownUntil: kept.until,
                resetsAt: kept.resetsAt
            };
        };

        if (failureClass !== null && ["authentication", SIGN_IN_REQUIRED_FAILURE_CLASS, "invalid_model"].includes(failureClass)) {
            const { streak, durationMs } = this.extendConfigStreak(provider);
            return record("config", durationMs, streak);
        }
        if (failureClass === PROBE_FAILURE_CLASS) {
            const streak = this.probeFailureStreak(provider) + 1;
            this.probeStreaks.set(provider, streak);
            return record("probe", Math.min(this.config.probeCooldownMaxMs, this.config.probeCooldownMs * 2 ** (streak - 1)), streak);
        }
        if (isHardLimitClass(failureClass ?? "")) {
            // A limit may carry the provider's own reset deadline. It is normalized
            // the way the bridge boundary normalizes it, so the stored value is
            // always an ISO-8601 UTC instant the router can compare with its clock.
            const statedReset = normalizeResetsAt(resetsAt);
            const declared = statedReset ? Date.parse(statedReset) : NaN;
            const hasFutureReset = Number.isFinite(declared) && declared > now;
            if (structured || hasFutureReset) {
                if (Number.isNaN(declared)) {
                    // The reported limit named no window, so the only policy left is the
                    // bounded escalating ladder capped by `hardCooldownMaxMs`.
                    const streak = this.failureStreak(provider) + 1;
                    this.failureStreaks.set(provider, streak);
                    const durationMs = Math.min(this.config.hardCooldownMaxMs, this.config.hardCooldownMs * 2 ** (streak - 1));
                    return record("hard", durationMs, streak, now + durationMs);
                }
                if (declared <= now) {
                    // The window the provider named has already passed, so there is
                    // nothing to wait for: the route gets the short cooldown and is
                    // retried soon.
                    const until = now + this.config.providerCooldownMs;
                    return record("hard", until - now, 0, until, statedReset);
                }
                // A reported reset is the provider's own deadline, and the router holds
                // it whole (unbounded) until that instant. An inferred stated reset is
                // read from free text, so it is held as a hard cooldown until the reset
                // (surviving restarts and blocking routing/Console) but bounded by
                // `hardCooldownMaxMs`. An inferred hard-limit class with no stated
                // future reset stays on the transient ladder below so one stray keyword
                // cannot lock a provider out.
                const durationMs = structured ? declared - now : Math.min(declared - now, this.config.hardCooldownMaxMs);
                return record("hard", durationMs, 0, now + durationMs, statedReset);
            }
        }
        const streak = this.failureStreak(provider) + 1;
        this.failureStreaks.set(provider, streak);
        return record("transient", Math.min(this.config.providerCooldownMaxMs, this.config.providerCooldownMs * 2 ** (streak - 1)), streak);
    }

    nextRetryMs(candidates: readonly { provider: string; model: string }[], now = Date.now()): number {
        let earliest: number | null = null;
        for (const { provider, model } of candidates) {
            const entry = this.get(provider, now, model);
            if (entry && entry.kind !== "config" && entry.until > now && (earliest === null || entry.until < earliest)) earliest = entry.until;
        }
        return earliest === null ? 0 : earliest - now;
    }

    allowsLastResort(entry: CooldownEntry | null, now = Date.now()): boolean {
        if (!entry) return true;
        return entry.kind !== "config" && !doesHardCooldownBlockAttempt(entry, now);
    }

    /**
    A hold as every status, routing and eligibility answer states it.
    */
    describe(entry: CooldownEntry, now = Date.now()): ControlApiProviderCooldown {
        const since = new Date(entry.since);
        return {
            kind: entry.kind,
            failureClass: entry.failureClass ?? null,
            // Historical observation metadata may be malformed; do not hide a valid hold or invent its start.
            ...(Number.isFinite(since.getTime()) && { since: since.toISOString() }),
            until: new Date(entry.until).toISOString(),
            resetsAt: entry.resetsAt ?? null,
            lastResortEligible: this.allowsLastResort(entry, now),
            scope: entry.model === undefined ? "provider" : "model",
            ...(entry.model !== undefined && { model: entry.model })
        };
    }

    summary(candidates: readonly { provider: string; model: string }[], now = Date.now(), role: ProviderRole = "subagent"): CooldownSummary[] {
        const seen = new Set<string>();
        return candidates
            .filter(({ provider }) => !seen.has(provider) && seen.add(provider))
            .map(({ provider, model }) => {
                if (this.runtime.isProviderEnabled && !this.runtime.isProviderEnabled(provider, role)) {
                    return {
                        provider,
                        model,
                        state: "disabled",
                        failureClass: "provider_disabled",
                        resetsAt: null,
                        retryAfterMs: 0,
                        detail: null
                    };
                }
                const entry = this.get(provider, now, model);
                return {
                    provider,
                    model,
                    state: entry ? entry.kind : "available",
                    failureClass: entry ? entry.failureClass : (this.runtime.lastFailureClass?.(provider) ?? null),
                    resetsAt: entry ? entry.resetsAt : null,
                    retryAfterMs: entry ? entry.until - now : 0,
                    detail: entry?.detail ?? null
                };
            });
    }

    persistedEntries(): PersistedCooldownEntry[] {
        const hard = Array.from(this.cooldowns.entries(), ([provider, entry]) => ({
            provider,
            ...entry
        })).filter((entry) => entry.kind === "hard");
        const modelRefusals: PersistedCooldownEntry[] = [];
        for (const [key, entry] of this.modelCooldowns) {
            if (entry.kind !== "config" || entry.failureClass !== "model_unavailable") continue;
            const separator = key.indexOf("\0");
            if (separator < 1 || entry.model !== key.slice(separator + 1)) continue;
            modelRefusals.push({ provider: key.slice(0, separator), ...entry });
        }
        return [...hard, ...modelRefusals];
    }

    restorePersistedEntries(entries: readonly unknown[], now = Date.now()): void {
        for (const entry of entries) {
            if (!isRecord(entry)) continue;
            const scope = persistedCooldownScope(entry);
            if (!scope || (this.runtime.isKnownProvider && !this.runtime.isKnownProvider(scope.provider))) continue;
            const timing = restorePersistedTiming(entry, scope.model, now);
            if (!timing) continue;
            const { until, resetsAt } = timing;
            const common = {
                until,
                failureClass: typeof entry.failureClass === "string" ? entry.failureClass : null,
                since: typeof entry.since === "number" ? entry.since : now
            };
            this.invalidateScope(scope.model === null ? scope.provider : modelKey(scope.provider, scope.model));
            if (scope.model === null) {
                this.cooldowns.set(scope.provider, { ...common, kind: "hard", resetsAt });
            } else {
                this.modelCooldowns.set(modelKey(scope.provider, scope.model), {
                    ...common,
                    kind: "config",
                    resetsAt: null,
                    model: scope.model,
                    detail: typeof entry.detail === "string" ? entry.detail : null
                });
            }
        }
    }
}

/**
A new observation may extend, but never shorten, a retained deadline.
*/
export function retainCooldownDeadline(current: CooldownEntry | undefined, observation: CooldownEntry): CooldownEntry {
    return current && (current.until > observation.until || (current.until === observation.until && current.since >= observation.since))
        ? current
        : observation;
}

/**
Keep a representable persisted deadline as-is. Corrupt evidence cannot hold a
provider indefinitely, but an independent valid declared reset can.
*/
function restorePersistedTiming(entry: Record<string, unknown>, model: string | null, now: number): Pick<CooldownEntry, "until" | "resetsAt"> | null {
    const persistedUntil = Number(entry.until);
    const resetsAt = model === null ? normalizeResetsAt(entry.resetsAt) : null;
    const until = isRepresentableCooldownDeadline(persistedUntil) ? persistedUntil : Date.parse(resetsAt ?? "");
    return isRepresentableCooldownDeadline(until) && until > now ? { until, resetsAt } : null;
}

function persistedCooldownScope(entry: Record<string, unknown>): { provider: string; model: string | null } | null {
    if (typeof entry.provider !== "string") return null;
    if (entry.kind === "hard" && entry.model === undefined) return { provider: entry.provider, model: null };
    if (
        entry.kind !== "config" ||
        entry.failureClass !== "model_unavailable" ||
        typeof entry.model !== "string" ||
        entry.model.length === 0 ||
        entry.model.includes("\0")
    )
        return null;
    return { provider: entry.provider, model: entry.model };
}

/**
Whether a cooldown makes the route ineligible for any attempt.

A provider that declared it is out of usage until a reset time still in the
future cannot serve before then, so no path may attempt it: the fallback
chain skips such a route (see `allowsLastResort`), and a direct concrete
request, which has no alternative candidate to fall back to, has to refuse
it locally instead of asking the provider again. The rule lives here so the
two paths cannot drift.

A `hard` cooldown with no known reset stays attemptable: the provider named
no window, so a bounded probe is the only way to learn whether it recovered.
*/
export function doesHardCooldownBlockAttempt(entry: CooldownEntry | null, now = Date.now()): entry is CooldownEntry {
    if (!entry || entry.kind !== "hard" || !entry.resetsAt) return false;
    const resetsAt = Date.parse(entry.resetsAt);
    return Number.isFinite(resetsAt) && resetsAt > now;
}

function modelKey(provider: string, model: string): string {
    return `${provider}\0${model}`;
}

function liveEntry(entries: Map<string, CooldownEntry>, key: string, now: number): CooldownEntry | null {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.until > now) return entry;
    entries.delete(key);
    return null;
}

export const COOLDOWNS = new ProviderCooldowns();
