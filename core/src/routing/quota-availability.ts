import type { QuotaAxiAvailability, QuotaAxiProvider, QuotaAxiReport } from "./quota-report-schema.ts";

/**
A fresh, authoritative quota scope that quota-axi says is exhausted now.
*/
export interface ProviderQuotaExhaustion {
    readonly scope: string;
    readonly limitingWindowId: string;
}

export type QuotaAvailability = QuotaAxiAvailability;

const AUTHORITATIVE_RUNWAY_STATUSES: ReadonlySet<string> = new Set(["exhausted_now", "through_reset", "projected_exhaustion"]);

/**
Both exhaustion and recovery require known, trusted bounding windows.
*/
export function isAuthoritativeQuotaScope(entry: QuotaAxiProvider, availability: QuotaAvailability): boolean {
    if (!availability || typeof availability.scope !== "string" || availability.status !== "known" || availability.boundConflict !== undefined) {
        return false;
    }
    const runwayStatus = availability.runway?.status;
    if (
        runwayStatus === undefined ||
        !AUTHORITATIVE_RUNWAY_STATUSES.has(runwayStatus) ||
        !Array.isArray(availability.boundedBy) ||
        availability.boundedBy.length === 0
    ) {
        return false;
    }
    if (
        runwayStatus === "exhausted_now" &&
        (typeof availability.runway?.limitingWindowId !== "string" || !availability.boundedBy.includes(availability.runway.limitingWindowId))
    ) {
        return false;
    }
    return availability.boundedBy.every(
        (id) =>
            typeof id === "string" &&
            !entry.state.untrustedWindowIds?.includes(id) &&
            entry.windows.some((window) => window?.id === id && window.shareOf === undefined)
    );
}

export function authoritativeExhaustion(entry: QuotaAxiProvider, availability: QuotaAvailability): ProviderQuotaExhaustion | null {
    const limitingWindowId = availability?.runway?.limitingWindowId;
    if (typeof limitingWindowId !== "string" || availability?.runway?.status !== "exhausted_now" || !isAuthoritativeQuotaScope(entry, availability)) {
        return null;
    }
    return { scope: availability.scope, limitingWindowId };
}

/**
The providers the one Antigravity service (the `agy` CLI behind its bridge)
serves.

AutoDev routes agy's Gemini and effort-suffixed Claude/GPT-OSS model families
separately so each route owns its model set and reactive cooldowns.
This route partition is not a quota identity: quota-axi reports the service
as `agy`. The Console preserves that identity and shows the shared usage
beneath each route served by this service without rewriting the report.
The Runtime owns which model ids each route serves
(`runtime/src/shared/provider-model-ids.ts`); the Console needs only the ids,
for the behaviour both share: agy fixes a model's reasoning effort in
its id (`-low`, `-medium`, `-high`).
*/
export const ANTIGRAVITY_PROVIDERS = Object.freeze(["antigravity-gemini", "antigravity-claude-gpt"] as const);

export type AntigravityProvider = (typeof ANTIGRAVITY_PROVIDERS)[number];

/**
Whether a provider id is one the Antigravity service serves.
*/
export function isAntigravityProvider(provider: string): provider is AntigravityProvider {
    return (ANTIGRAVITY_PROVIDERS as readonly string[]).includes(provider);
}

/**
The AutoDev route each Antigravity quota scope belongs to.

quota-axi interprets Antigravity's Gemini and Claude/GPT quotas as separate
scopes and names the windows that bound each one. Which
AutoDev route a scope serves is AutoDev's own routing vocabulary, so that
mapping stays here; the window ids that bound a scope do not, because quota-axi
already publishes them as the scope's `boundedBy`.
*/
const ANTIGRAVITY_SCOPE_ROUTES: Readonly<Record<string, AntigravityProvider>> = Object.freeze({
    gemini: ANTIGRAVITY_PROVIDERS[0],
    claude_gpt: ANTIGRAVITY_PROVIDERS[1]
});

export function antigravityRouteForScope(scope: string): string | null {
    return ANTIGRAVITY_SCOPE_ROUTES[scope] ?? null;
}

/**
The window ids each Antigravity route is bounded by, as quota-axi published
them.

The report's scopes name the windows that bound them, so the route-to-window
binding is read from the report rather than reconstructed from a window id's
spelling. A scope quota-axi did not publish contributes no windows, so an
unfamiliar group is shown under no route instead of under a guessed one.
*/
export function antigravityRouteWindows(entry: QuotaAxiProvider): ReadonlyMap<string, ReadonlySet<string>> {
    const routes = new Map<string, Set<string>>();
    const availabilities = entry.quotaSemantics?.effectiveAvailability ?? [];
    for (const availability of availabilities) {
        const route = antigravityRouteForScope(availability.scope);
        if (!route) continue;
        const windows = routes.get(route) ?? new Set<string>();
        for (const windowId of availability.boundedBy) windows.add(windowId);
        routes.set(route, windows);
    }
    return routes;
}

/**
The Copilot window that meters the capacity AutoDev routes to Copilot.

quota-axi reports Copilot's `chat`, `completions` and `premium_interactions`
monthly windows but publishes no effective availability for them, because it
does not know how they bound one another. AutoDev does: it routes Copilot only
for agentic work, which GitHub meters against the premium-request allowance.
`chat` and `completions` meter IDE chat and inline completions, which AutoDev
never spends, so a full `chat` window must not keep an exhausted Copilot
looking ready. Like the Antigravity scope routes, this binding is AutoDev's
routing vocabulary and lives here.
*/
const COPILOT_ROUTING_WINDOW_ID = "premium_interactions";

/**
AutoDev's provider-wide Copilot scope, bounded by the premium-request window.

The allowance is a monthly budget quota-axi cannot pace, so the scope has two
states: exhausted once no premium requests remain, and otherwise live until
the window resets. Each fresh read requalifies it, so a raised budget clears
the exhaustion at the next read rather than at the reset.
*/
function copilotRoutingAvailability(entry: QuotaAxiProvider): QuotaAvailability | null {
    const window = entry.windows.find((item) => item.id === COPILOT_ROUTING_WINDOW_ID);
    if (window === undefined || typeof window.percentRemaining !== "number" || !Number.isFinite(window.percentRemaining)) return null;
    const boundedBy = [window.id];
    return {
        scope: "all_models",
        status: "known",
        effectivePercentRemaining: window.percentRemaining,
        boundedBy,
        limitingWindowIds: boundedBy,
        runway: window.percentRemaining <= 0 ? { status: "exhausted_now", limitingWindowId: window.id } : { status: "through_reset" }
    };
}

/**
The routing scopes one provider's quota entry is judged by.

quota-axi's published scopes, when it publishes any; for Copilot, whose
windows quota-axi leaves unresolved, the scope AutoDev derives from the
premium-request window.
*/
export function routingAvailabilities(entry: QuotaAxiProvider): readonly QuotaAvailability[] {
    const published = entry.quotaSemantics?.effectiveAvailability;
    if (Array.isArray(published) && published.length > 0) return published;
    if (entry.provider !== "copilot") return [];
    const derived = copilotRoutingAvailability(entry);
    return derived === null ? [] : [derived];
}

export function isProviderWideRoutingScope(scope: string): boolean {
    return scope === "all_models" || scope === "all_products";
}

function isModelScope(scope: string): boolean {
    return scope.startsWith("model:");
}

/**
The exhaustion that leaves a single-route provider unable to serve anything.

A provider-wide scope (`all_models`/`all_products`), when reported, is the
whole verdict: one exhausted model under a live provider-wide scope (Claude's
`model:opus`) leaves the provider's other models serving. A provider that
reports no provider-wide scope meters its capacity only per model family --
MiniMax's `model:general`, bounded by both a 5h and a 7d window -- so it is
exhausted once every model scope it reports is exhausted, whichever of its
windows ran out. Non-routing workloads (`code_review`, `tools`, ...) never
decide it.
*/
function providerRouteExhaustion(entry: QuotaAxiProvider): ProviderQuotaExhaustion | null {
    const availabilities = routingAvailabilities(entry);
    const providerWide = availabilities.filter((availability) => isProviderWideRoutingScope(availability.scope));
    if (providerWide.length > 0) {
        for (const availability of providerWide) {
            const candidate = authoritativeExhaustion(entry, availability);
            if (candidate !== null) return candidate;
        }
        return null;
    }
    const modelScopes = availabilities.filter((availability) => isModelScope(availability.scope));
    if (modelScopes.length === 0) return null;
    let first: ProviderQuotaExhaustion | null = null;
    for (const availability of modelScopes) {
        const candidate = authoritativeExhaustion(entry, availability);
        if (candidate === null) return null;
        first ??= candidate;
    }
    return first;
}

/**
The shared Antigravity service has separate AutoDev routes. Do not fan an
unfamiliar limiter out to every route row: both its quota scope and
authoritative limiting window must identify the same family.
*/
function antigravityExhaustions(entry: QuotaAxiProvider): [string, ProviderQuotaExhaustion][] {
    const routes: [string, ProviderQuotaExhaustion][] = [];
    const availabilities = entry.quotaSemantics?.effectiveAvailability ?? [];
    for (const availability of availabilities) {
        const candidate = authoritativeExhaustion(entry, availability);
        if (candidate === null) continue;
        const route = antigravityRouteForScope(candidate.scope);
        if (route !== null) routes.push([route, candidate]);
    }
    return routes;
}

function hasValidGeneratedAt(report: QuotaAxiReport): boolean {
    return Number.isFinite(Date.parse(report.generatedAt));
}

export function isFreshQuotaEntry(entry: QuotaAxiProvider): boolean {
    return entry.state.status === "fresh" && !entry.state.stale;
}

/**
How much of the quota report can support an exhaustion count.

Exhaustion is only ever projected from fresh readings, so a count of zero is
an observation only when some fresh reading exists. `partial` means some
entries are stale, failed or unreadable, so providers they cover are not
known to be non-exhausted.
*/
export type QuotaExhaustionEvidence = "fresh" | "partial" | "stale" | "invalid" | "missing";

export function quotaExhaustionEvidence(report: QuotaAxiReport | null): QuotaExhaustionEvidence {
    if (report === null) return "missing";
    if (!hasValidGeneratedAt(report)) return "invalid";
    const fresh = report.providers.filter(isFreshQuotaEntry).length;
    if (fresh === 0) return "stale";
    return fresh === report.providers.length ? "fresh" : "partial";
}

/**
Projects quota-axi's explicit, fresh exhaustion verdicts onto Console
provider rows: a provider is exhausted when *any* window bounding the
capacity it routes is exhausted -- a free 5h window does not make a provider
with an exhausted 7d window usable. Non-routing workloads (such as
`code_review`, `tools`, or `grok_bot`), a single model scope beside a
live provider-wide scope, stale readings, and raw percentages do not mark a
usable provider unavailable.
*/
export function exhaustedQuotaByProvider(report: QuotaAxiReport | null): ReadonlyMap<string, ProviderQuotaExhaustion> {
    const exhausted = new Map<string, ProviderQuotaExhaustion>();
    if (report === null || !hasValidGeneratedAt(report)) return exhausted;

    for (const entry of report.providers) {
        if (!isFreshQuotaEntry(entry)) continue;
        if (entry.provider !== "agy") {
            const candidate = providerRouteExhaustion(entry);
            if (candidate !== null && !exhausted.has(entry.provider)) exhausted.set(entry.provider, candidate);
            continue;
        }
        for (const [providerId, candidate] of antigravityExhaustions(entry)) {
            if (!exhausted.has(providerId)) exhausted.set(providerId, candidate);
        }
    }
    return exhausted;
}

/**
The allocation exclusion is evidence, not a health/cooldown mutation.
*/
export interface CandidateQuotaExclusion extends ProviderQuotaExhaustion {
    readonly source: "quota-axi";
    readonly resetsAt: string | null;
}

/**
Only known credential lanes are usable for managed allocations. A browser
account is not inferred from a CLI subscription. Expanded/ambiguous lanes
require explicit identity binding before they can exclude a candidate.
*/
export function quotaEntryForCandidate(report: QuotaAxiReport | null, provider: string): QuotaAxiProvider | null {
    if (!report || !Array.isArray(report.providers)) return null;
    const identity = provider.startsWith("antigravity-") ? "agy" : provider;
    if (!["agy", "claude", "codex", "minimax", "copilot"].includes(identity)) return null;
    const matching = report.providers.filter((entry) => entry.provider === identity);
    const key = identity === "codex" ? "codex-home" : "default";
    const bound = matching.filter(
        (entry) =>
            (Array.isArray(entry.accountKeys) && entry.accountKeys.includes(key)) ||
            (entry.accountKeys === undefined && !entry.accountKey && matching.length === 1)
    );
    return bound.length === 1 ? bound[0]! : null;
}

const MINIMAX_MODEL_RE = /^minimax-m[0-9]/u;
const CLAUDE_MODEL_SCOPE_MATCHERS: ReadonlyMap<string, { readonly family: string; readonly pattern: RegExp }> = new Map(
    (["opus", "sonnet", "haiku", "fable"] as const).map((family) => [
        `model:${family}`,
        { family, pattern: new RegExp(`^claude-(?:[0-9]+-)?${family}(?:-|$)`, "u") }
    ])
);

/**
Model scope names are vendor-owned; match only established families.
*/
function doesScopeCoverCandidate(provider: string, model: string, exhaustion: ProviderQuotaExhaustion): boolean {
    const { scope } = exhaustion;
    if (provider.startsWith("antigravity-")) return antigravityRouteForScope(scope) === provider;
    if (isProviderWideRoutingScope(scope)) return true;
    const normalized = model.toLowerCase();
    if (provider === "claude") {
        const matcher = CLAUDE_MODEL_SCOPE_MATCHERS.get(scope);
        return matcher !== undefined && (normalized === matcher.family || matcher.pattern.test(normalized));
    }
    if (provider === "minimax") return scope === "model:general" && MINIMAX_MODEL_RE.test(normalized);
    return scope === `model:${normalized}`;
}

/**
Evaluate a single known credential lane. A fresh observation can exclude
through its explicit reset; without a reset, the caller's observation age
bounds the decision. Expired windows cannot exclude a new allocation.
*/
export function candidateQuotaExclusion(
    entry: QuotaAxiProvider | null,
    candidate: { provider: string; model: string },
    observedAt: number,
    now: number,
    maxAgeMs: number
): CandidateQuotaExclusion | null {
    if (!entry || !entry.state || !isFreshQuotaEntry(entry) || !Number.isFinite(observedAt) || observedAt > now || !Array.isArray(entry.windows))
        return null;
    const refreshedAt = Date.parse(entry.state.refreshedAt ?? "");
    const observation = Number.isFinite(refreshedAt) ? Math.min(observedAt, refreshedAt) : observedAt;
    for (const availability of routingAvailabilities(entry)) {
        const exhaustion = authoritativeExhaustion(entry, availability);
        if (!exhaustion || !doesScopeCoverCandidate(candidate.provider, candidate.model, exhaustion)) continue;
        const window = entry.windows.find((item) => item.id === exhaustion.limitingWindowId);
        const resetsAt = window?.resetsAt ?? null;
        const reset = Date.parse(resetsAt ?? "");
        // Only observations fresh when accepted may establish durable exclusion.
        if (Number.isFinite(reset) ? reset <= now : now - observation > maxAgeMs) continue;
        return {
            ...exhaustion,
            source: "quota-axi",
            resetsAt: Number.isFinite(reset) ? resetsAt : null
        };
    }
    return null;
}
