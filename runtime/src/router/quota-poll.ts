/**
The quota poll: the Runtime's one record of the quota-axi report and of when
each provider's vendor was last asked for it.

quota-axi is the single source of every provider's usage. The Runtime only
decides *when* to ask it about each provider, and two vendor facts shape
that decision.

A vendor that refuses a read says when to try again, in the entry's own
`state.retryAfter`. The refusal can arrive as `rate_limited` (nothing to
show) or as `stale` (quota-axi serving its last good reading while the
vendor refuses), and either way the next request before that moment is the
request the vendor just asked us not to make.

Claude's quota is read through one small Claude Code inference call (see
`quotaAxiArgs`), so every read spends a little of the quota it reports.
Claude is therefore asked at most once per `QUOTA_READ_INTERVAL_MS.claude`.

Both waits outlive the process: the record is persisted with the router's
state, so a restart neither forgets a retry moment nor spends another read.
A provider that is waiting keeps the entry it had -- state, error, windows
and retry moment carried forward unchanged -- so the Console keeps showing
what was last read and why it is not newer.
*/
import {
  authoritativeQuotaScope,
  candidateQuotaExclusion,
  type CandidateQuotaExclusion,
  isFreshQuotaEntry,
  quotaEntryForCandidate
} from "@simulatorlife/autodev-core";
import type { QuotaAxiResponse } from "quota-axi";

type QuotaAxiEntry = QuotaAxiResponse["providers"][number];

/**
The shortest time between two vendor reads of one provider, for vendors
whose quota endpoint cannot be read on every poll tick. A provider absent
here is read on every tick.
*/
export const QUOTA_READ_INTERVAL_MS: Readonly<Record<string, number>> =
  Object.freeze({ claude: 5 * 60_000 });

/**
What one poll tick should ask quota-axi for.
*/
export interface QuotaPollPlan {
  /**
  The providers to read; `null` reads every provider quota-axi knows.
  */
  readonly providers: readonly string[] | null;
  /**
  The providers whose entries are carried forward unread.
  */
  readonly deferred: ReadonlySet<string>;
}

/**
The quota-axi command line for one plan's read.

The bridge's Claude token is a Claude Code inference token: it lacks the
`user:profile` scope Anthropic's OAuth usage endpoint requires, so that
endpoint can never answer for it: it refuses with a 403 scope denial
(`claude_env_usage_scope_unavailable`) or a 429 it never lifts. quota-axi's
supported reading for exactly that credential is
`--allow-claude-inference` (taken after either refusal, the 429 via
`patches/quota-axi@0.1.69.patch`): one bounded
"Reply OK" Claude Code call whose rate-limit headers carry the session and
weekly windows. That spends a tiny amount of Claude quota per read, which
is why Claude has its own read interval. quota-axi rejects the flag on a
read that does not include Claude, so it rides only on reads that do.
*/
export function quotaAxiArgs(plan: QuotaPollPlan): string[] {
  const arguments_ = ["--json", "--no-credential-refresh"];
  if (plan.providers !== null)
    arguments_.push(`--provider=${plan.providers.join(",")}`);
  if (plan.providers === null || plan.providers.includes("claude"))
    arguments_.push("--allow-claude-inference");
  return arguments_;
}

/**
The persisted form of the poll's record.
*/
export interface QuotaPollPersistence {
  readonly report: QuotaAxiResponse | null;
  readonly readAt: Readonly<Record<string, number>>;
  readonly routingEvidence?: Readonly<Record<string, readonly RoutingQuotaObservation[]>>;
}

interface RoutingQuotaObservation {
  readonly entry: QuotaAxiEntry;
  readonly observedAt: number;
}

function observationScope(observation: RoutingQuotaObservation): string {
  return observation.entry.quotaSemantics!.effectiveAvailability[0]!.scope;
}

// No-reset evidence must be requalified; Claude is read every five minutes.
export const QUOTA_ROUTING_MAX_AGE_MS = 10 * 60_000;

function retryPending(entry: QuotaAxiEntry, nowMs: number): boolean {
  const retryAt = Date.parse(entry.state?.retryAfter ?? "");
  return Number.isFinite(retryAt) && retryAt > nowMs;
}

function isQuotaAxiReport(value: unknown): value is QuotaAxiResponse {
  if (value === null || typeof value !== "object") return false;
  const report = value as Partial<QuotaAxiResponse>;
  return (
    typeof report.generatedAt === "string" &&
    Array.isArray(report.providers) &&
    report.providers.every(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.provider === "string" &&
        Array.isArray(entry.windows) &&
        entry.state !== null &&
        typeof entry.state === "object"
    )
  );
}

export class QuotaPoll {
  private current: QuotaAxiResponse | null = null;
  private readonly readAt = new Map<string, number>();
  private readonly routingEvidence = new Map<string, readonly RoutingQuotaObservation[]>();
  private readonly intervals: Readonly<Record<string, number>>;

  constructor(
    intervals: Readonly<Record<string, number>> = QUOTA_READ_INTERVAL_MS
  ) {
    this.intervals = intervals;
  }

  /**
  The report as last read, with waiting providers' entries carried.
  */
  get report(): QuotaAxiResponse | null {
    return this.current;
  }

  /**
  Why a provider is not asked on this tick: its vendor named a retry moment
  that has not arrived, or its last read is younger than its interval.
  */
  private isWaiting(entry: QuotaAxiEntry, nowMs: number): boolean {
    if (retryPending(entry, nowMs)) return true;
    const interval = this.intervals[entry.provider] ?? 0;
    const lastRead = this.readAt.get(entry.provider);
    return lastRead !== undefined && nowMs - lastRead < interval;
  }

  /**
  The read this tick should make, or `null` when every provider is waiting
  and there is nothing to ask.
  
  The first read asks every provider. After that the set is closed over the
  providers the report already carries, which is quota-axi's own provider
  list for a pinned version.
  */
  plan(nowMs: number): QuotaPollPlan | null {
    if (this.current === null) return { providers: null, deferred: new Set() };
    const deferred = new Set<string>();
    const due: string[] = [];
    for (const entry of this.current.providers) {
      if (this.isWaiting(entry, nowMs)) deferred.add(entry.provider);
      else due.push(entry.provider);
    }
    if (due.length === 0) return null;
    return { providers: deferred.size === 0 ? null : due, deferred };
  }

  /**
  Take the report a plan's read produced: the providers that were read, plus
  the carried entries of the ones that were deferred.
  */
  accept(next: QuotaAxiResponse, plan: QuotaPollPlan, nowMs: number): void {
    if (!isQuotaAxiReport(next)) throw new Error("Invalid quota-axi report.");
    const reportTime = Date.parse(next.generatedAt);
    for (const provider of new Set(next.providers.map((entry) => entry.provider))) {
      this.readAt.set(provider, nowMs);
      const route = provider === "agy" ? "antigravity-gemini" : provider;
      const entry = quotaEntryForCandidate(next, route);
      if (!entry) {
        // Ambiguous or changed credential selection must not inherit a block.
        this.routingEvidence.delete(provider);
        continue;
      }
      if (!isFreshQuotaEntry(entry) || !Number.isFinite(reportTime) || reportTime > nowMs) continue;
      const refreshedAt = Date.parse(entry.state.refreshedAt ?? "");
      const observedAt = Math.min(nowMs, reportTime, Number.isFinite(refreshedAt) ? refreshedAt : nowMs);
      if (nowMs - observedAt > QUOTA_ROUTING_MAX_AGE_MS) continue;
      const prior = this.routingEvidence.get(provider) ?? [];
      const observations = new Map(prior.map((item) => [observationScope(item), item]));
      const scopes = entry.quotaSemantics?.effectiveAvailability;
      if (!Array.isArray(scopes)) continue;
      for (const scope of scopes) {
        if (!authoritativeQuotaScope(entry, scope)) continue;
        const old = observations.get(scope.scope);
        if (old && observedAt < old.observedAt) continue;
        observations.set(scope.scope, {
          observedAt,
          entry: {
            ...entry,
            quotaSemantics: { ...entry.quotaSemantics!, effectiveAvailability: [scope] }
          }
        });
      }
      this.routingEvidence.set(provider, [...observations.values()]);
    }
    const previous = this.current;
    if (previous === null || plan.deferred.size === 0) {
      this.current = next;
      return;
    }
    const updated = new Set(next.providers.map((entry) => entry.provider));
    const carried = previous.providers.filter(
      (entry) => plan.deferred.has(entry.provider) && !updated.has(entry.provider)
    );
    this.current = { ...next, providers: [...next.providers, ...carried] };
  }

  exclusion(candidate: { provider: string; model: string }, now = Date.now()): CandidateQuotaExclusion | null {
    const identity = candidate.provider.startsWith("antigravity-") ? "agy" : candidate.provider;
    for (const observation of this.routingEvidence.get(identity) ?? []) {
      const exclusion = candidateQuotaExclusion(
        observation.entry, candidate, observation.observedAt, now, QUOTA_ROUTING_MAX_AGE_MS
      );
      if (exclusion) return exclusion;
    }
    return null;
  }

  persistenceSnapshot(): QuotaPollPersistence {
    return {
      report: this.current,
      readAt: Object.fromEntries(this.readAt),
      routingEvidence: Object.fromEntries(this.routingEvidence)
    };
  }

  /**
  Restore a persisted record. A malformed record is discarded whole: the
  poll then starts with a full read, as a first start does.
  */
  restore(value: unknown): boolean {
    this.current = null;
    this.readAt.clear();
    this.routingEvidence.clear();
    if (value === null || typeof value !== "object") return false;
    const { report, readAt, routingEvidence } = value as Partial<QuotaPollPersistence>;
    if (!isQuotaAxiReport(report)) return false;
    this.current = report;
    if (readAt !== null && typeof readAt === "object") {
      for (const [provider, at] of Object.entries(readAt)) {
        if (typeof at === "number" && Number.isFinite(at))
          this.readAt.set(provider, at);
      }
    }
    if (routingEvidence && typeof routingEvidence === "object") {
      for (const [provider, observations] of Object.entries(routingEvidence)) {
        const route = provider === "agy" ? "antigravity-gemini" : provider;
        if (quotaEntryForCandidate(report, route) === null || !Array.isArray(observations)) continue;
        const valid = observations.filter((observation: RoutingQuotaObservation) => {
          if (!observation || typeof observation !== "object" ||
              !Number.isFinite(observation.observedAt) ||
              observation.entry?.provider !== provider ||
              !isQuotaAxiReport({ generatedAt: report.generatedAt, providers: [observation.entry] }) ||
              !isFreshQuotaEntry(observation.entry)) return false;
          const scopes = observation.entry.quotaSemantics?.effectiveAvailability;
          return Array.isArray(scopes) && scopes.length === 1 &&
            authoritativeQuotaScope(observation.entry, scopes[0]!);
        });
        this.routingEvidence.set(provider, valid);
      }
    }
    return true;
  }
}

/**
The router process's quota poll.
*/
export const QUOTA_POLL = new QuotaPoll();

/**
 * Join worker-generation snapshots by individual vendor read time, not the
 * aggregate generatedAt (which also advances when another vendor is read).
 * A retiring worker may never replace a newer vendor observation.
 */
export function mergeQuotaPollPersistence(
  current: unknown,
  incoming: unknown
): QuotaPollPersistence | null {
  const left = new QuotaPoll();
  const right = new QuotaPoll();
  const hasLeft = left.restore(current);
  const hasRight = right.restore(incoming);
  if (!hasRight) return hasLeft ? left.persistenceSnapshot() : null;
  if (!hasLeft) return right.persistenceSnapshot();
  const a = left.persistenceSnapshot();
  const b = right.persistenceSnapshot();
  const reportA = a.report!;
  const reportB = b.report!;
  const providers = new Set([
    ...reportA.providers.map((entry) => entry.provider),
    ...reportB.providers.map((entry) => entry.provider)
  ]);
  const entries: QuotaAxiEntry[] = [];
  const readAt: Record<string, number> = { ...a.readAt };
  const routingEvidence: Record<string, readonly RoutingQuotaObservation[]> = {};
  for (const provider of providers) {
    const oldAt = a.readAt[provider] ?? -Infinity;
    const newAt = b.readAt[provider] ?? -Infinity;
    const selected = newAt > oldAt ? b : a;
    entries.push(...selected.report!.providers.filter((entry) => entry.provider === provider));
    const time = selected.readAt[provider];
    if (time !== undefined) readAt[provider] = time;
    const route = provider === "agy" ? "antigravity-gemini" : provider;
    if (quotaEntryForCandidate(selected.report, route) === null) continue;
    const observations = new Map<string, RoutingQuotaObservation>();
    for (const item of [
      ...(a.routingEvidence?.[provider] ?? []),
      ...(b.routingEvidence?.[provider] ?? [])
    ]) {
      const scope = observationScope(item);
      const prior = observations.get(scope);
      if (!prior || item.observedAt > prior.observedAt) observations.set(scope, item);
    }
    routingEvidence[provider] = [...observations.values()];
  }
  const latest = Date.parse(reportB.generatedAt) > Date.parse(reportA.generatedAt)
    ? reportB : reportA;
  return { report: { ...latest, providers: entries }, readAt, routingEvidence };
}
