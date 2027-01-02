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
`quotaAxiArguments`), so every read spends a little of the quota it reports.
Antigravity's is read by starting its CLI, which brings up every MCP server
the user configured before it answers. Both therefore have their own
vendor-specific read intervals. The stable ingress collects and publishes
one report for all managed generations; standalone workers own their own read.

Both waits outlive the process: the record is persisted with the router's
state, so a restart neither forgets a retry moment nor spends another read.
A provider that is waiting keeps the entry it had -- state, error, windows
and retry moment carried forward unchanged -- so the Console keeps showing
what was last read and why it is not newer.

A provider whose credential can change under the same lane needs its quota
evidence bound to the credential that answered the read. The poll owns that
binding: it captures the credential before a read and accepts the report
against it, so a report collected under one account can never refuse a
candidate another account would serve, and a credential that changed while
the read ran cannot be read as an answer about the credential the Runtime
holds now. Evidence that names no credential is not evidence: it is dropped
rather than guessed at.
*/
import path from "node:path";

import {
    type CandidateQuotaExclusion,
    candidateQuotaExclusion,
    isAuthoritativeQuotaScope,
    isFreshQuotaEntry,
    isQuotaAxiProvider,
    isQuotaAxiReport,
    isRecord,
    type ProviderCredential,
    publicQuotaEntry,
    type QuotaAxiProvider,
    type QuotaAxiReport,
    quotaEntryForCandidate,
    routingAvailabilities
} from "@simulatorlife/autodev-core";
import { runCommand } from "@simulatorlife/autodev-data/subprocess";

import {
    claudeCollectorCredential,
    claudeQuotaAxiEnvironment,
    isClaudeSubscriptionQuotaRead,
    readClaudeQuotaCredential
} from "../providers/claude-credential.ts";
import { readCodexQuotaCredential } from "../providers/codex-auth.ts";
import { findAgyBinary, findClaudeBinary } from "../shared/executables.ts";
import { resolveRuntimePackageManifest } from "../shared/runtime-source-root.ts";

type QuotaAxiEntry = QuotaAxiProvider;

// quota-axi 0.1.74's native Claude probe signals its detached process group
// and escalates after 2 seconds. The outer collector must outlive that
// cleanup window; killing it earlier strands the native process.
const QUOTA_COLLECTOR_KILL_GRACE_MS = 3000;
// Bound a stalled collector separately from shutdown. The installed collector
// performs provider reads concurrently, but native Claude, Keychain and
// credential/cache discovery can consume several tens of seconds each.
const QUOTA_COLLECTOR_TIMEOUT_MS = 180_000;
/**
The owner waits beyond direct cancellation escalation.
*/
export const QUOTA_READ_SETTLE_MS = QUOTA_COLLECTOR_KILL_GRACE_MS + 1000;

/**
The shortest time between two vendor reads of one provider, for vendors
whose quota is too costly to read on every poll tick. A provider absent here
is read on every tick.
*/
const QUOTA_READ_INTERVAL_MS: Readonly<Record<string, number>> = Object.freeze({ agy: 5 * 60_000, claude: 5 * 60_000 });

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
`patches/quota-axi@0.1.74.patch`): one bounded
"Reply OK" Claude Code call whose rate-limit headers carry the session and
weekly windows. That spends a tiny amount of Claude quota per read, which
is why Claude has its own read interval. quota-axi rejects the flag on a
read that does not include Claude, so it rides only on reads that do.
*/
export function quotaAxiArguments(plan: QuotaPollPlan): string[] {
    const arguments_ = ["--json", "--full", "--no-credential-refresh"];
    if (plan.providers !== null) arguments_.push(`--provider=${plan.providers.join(",")}`);
    if (plan.providers === null || plan.providers.includes("claude")) arguments_.push("--allow-claude-inference");
    return arguments_;
}

/**
The persisted form of the poll's record.
*/
export interface QuotaPollPersistence {
    readonly report: QuotaAxiReport | null;
    readonly readAt: Readonly<Record<string, number>>;
    readonly routingEvidence?: Readonly<Record<string, readonly RoutingQuotaObservation[]>>;
    /**
  The credential generation each bound provider's evidence belongs to; never
  part of the public report, and only a digest.
  */
    readonly credentialGenerations?: Readonly<Record<string, string>>;
}

interface RoutingQuotaObservation {
    readonly entry: QuotaAxiEntry;
    readonly observedAt: number;
}

function observationScope(observation: RoutingQuotaObservation): string {
    return observation.entry.quotaSemantics!.effectiveAvailability[0]!.scope;
}

const CREDENTIAL_GENERATION = /^[a-f0-9]{64}$/u;

// No-reset evidence must be requalified; the slowest providers are read every five minutes.
const QUOTA_ROUTING_MAX_AGE_MS = 10 * 60_000;

function isRetryPending(entry: QuotaAxiEntry, nowMs: number): boolean {
    const retryAt = Date.parse(entry.state?.retryAfter ?? "");
    return Number.isFinite(retryAt) && retryAt > nowMs;
}

/**
How a provider's routing evidence is bound to the credential that answered
the read.

A default lane key is not proof of which credential answered: the evidence
names the account it was collected under, and it has to be read through the
credential's own source.
*/
interface CredentialBinding {
    /**
  The credential the provider's evidence must be attributed to.
  */
    readonly credential: () => ProviderCredential | null;
    /**
    Capture an opaque credential from the exact collector environment.
    */
    readonly collectorCredential?: (environment: NodeJS.ProcessEnv) => ProviderCredential | null;
    /**
  Whether the entry was read through that credential's own source.
  */
    readonly readThrough: (entry: QuotaAxiEntry) => boolean;
}

/**
The providers whose quota evidence is bound to a credential.

A provider whose credential can change under the same lane needs a binding:
Codex uses its native OAuth account; Claude uses the exact subscription token
forwarded to the collector and the collector's successful source evidence.
*/
type CredentialQualification = CredentialBinding | "display_only";

const CREDENTIAL_BINDINGS: Readonly<Record<string, CredentialQualification>> = {
    codex: {
        credential: readCodexQuotaCredential,
        readThrough: (entry) => entry.source === "oauth" && Array.isArray(entry.accountKeys) && entry.accountKeys.includes("codex-home")
    },
    claude: {
        credential: readClaudeQuotaCredential,
        collectorCredential: claudeCollectorCredential,
        readThrough: isClaudeSubscriptionQuotaRead
    },
    // quota-axi reads the separate mmx/Pi credential stores or an env key.
    // Managed mcode uses its native OAuth/profile selection. None of those
    // collector sources proves which account and endpoint mcode will use.
    minimax: "display_only"
};

/**
A read that has begun.

The poll holds the credential it saw before the read, so the report that
comes back is bound to the credential that answered it. A credential that
changed while the read ran produced a report about a credential the Runtime
no longer holds, and such a report is not evidence.
*/
export interface QuotaPollRead {
    /**
  What this read asks quota-axi for.
  */
    readonly plan: QuotaPollPlan;
    /**
  Take the report this read produced, at the time it was taken.
  */
    accept(report: QuotaAxiReport, nowMs: number): void;
}

/**
How the poll is configured.
*/
export interface QuotaPollOptions {
    /**
  The shortest time between two vendor reads of one provider, for vendors
  whose quota endpoint cannot be read on every poll tick. A provider absent
  here is read on every tick.
  */
    readonly intervals?: Readonly<Record<string, number>>;
    /**
  The credential each bound provider's evidence is attributed to. A provider
  that declares no reader here is read with the credential the Runtime holds.
  */
    readonly credentials?: Readonly<Record<string, () => ProviderCredential | null>>;
}

export class QuotaPoll {
    private current: QuotaAxiReport | null = null;
    private readonly readAt = new Map<string, number>();
    private readonly routingEvidence = new Map<string, readonly RoutingQuotaObservation[]>();
    private readonly intervals: Readonly<Record<string, number>>;
    private readonly credentials: Readonly<Record<string, () => ProviderCredential | null>>;
    private readonly boundGenerations = new Map<string, string>();

    constructor(options: QuotaPollOptions = {}) {
        this.intervals = options.intervals ?? QUOTA_READ_INTERVAL_MS;
        this.credentials = options.credentials ?? {};
    }

    /**
  The binding a provider's evidence is held to, with the credential reader
  the caller injected when it declared one.
  */
    private bindingFor(provider: string): CredentialQualification | null {
        const declared = CREDENTIAL_BINDINGS[provider];
        if (declared === "display_only") return declared;
        const injected = this.credentials[provider];
        if (declared === undefined) return injected === undefined ? null : { credential: injected, readThrough: () => true };
        return injected === undefined ? declared : { credential: injected, readThrough: declared.readThrough };
    }

    /**
  Drop the evidence a provider holds: it was collected under a credential
  that no longer answers, so it describes nothing the Runtime can act on.
  */
    private invalidateEvidence(provider: string): void {
        this.boundGenerations.delete(provider);
        this.routingEvidence.delete(provider);
    }

    /**
  Bind the evidence this entry carries to the credential that answered it.

  A provider whose evidence is bound to a credential keeps only evidence that
  names one: the credential the poll saw before the read, the account the
  entry reports and the source it was read through must all agree. Evidence
  that names no credential is not evidence, and it is dropped rather than
  guessed at.
  */
    private bindEvidence(provider: string, entry: QuotaAxiEntry, before: ProviderCredential | null): boolean {
        const binding = this.bindingFor(provider);
        if (binding === null) return true;
        if (binding === "display_only" || !before) {
            this.invalidateEvidence(provider);
            return false;
        }
        const after = binding.credential();
        const account = isRecord(entry.account) ? entry.account : null;
        if (
            !after ||
            !CREDENTIAL_GENERATION.test(before.generation) ||
            before.generation !== after.generation ||
            before.accountId !== after.accountId ||
            (after.accountId !== null &&
                ((account?.accountId !== undefined && account.accountId !== after.accountId) || account?.identityStatus === "unverified"))
        ) {
            this.invalidateEvidence(provider);
            return false;
        }
        if (this.boundGenerations.get(provider) !== after.generation) this.invalidateEvidence(provider);
        if (entry.state.status === "auth_required" || entry.state.authStatus === "unusable") {
            this.invalidateEvidence(provider);
            return false;
        }
        // A reused entry is an earlier answer served from the collector's cache,
        // not a reading; a reading that is not fresh says nothing new and must
        // not unbind what is already bound.
        if (entry.state.reused === true) return false;
        if (!isFreshQuotaEntry(entry)) return this.boundGenerations.get(provider) === after.generation;
        if (!binding.readThrough(entry) || (after.accountId !== null && account?.accountId !== after.accountId)) {
            this.invalidateEvidence(provider);
            return false;
        }
        this.boundGenerations.set(provider, after.generation);
        return true;
    }

    /**
  Why a provider is not asked on this tick: its vendor named a retry moment
  that has not arrived, or its last read is younger than its interval.
  */
    private isWaiting(provider: string, nowMs: number): boolean {
        if (this.current?.providers.some((entry) => entry.provider === provider && isRetryPending(entry, nowMs))) return true;
        const interval = this.intervals[provider] ?? 0;
        const lastRead = this.readAt.get(provider);
        // A restored read time from before a backward wall-clock adjustment
        // cannot establish an elapsed interval. Keep the vendor retry guard
        // above, but allow the normal poll to requalify this lane.
        return lastRead !== undefined && lastRead <= nowMs && nowMs - lastRead < interval;
    }

    /**
  The read this tick should make, or `null` when every provider is waiting
  and there is nothing to ask.

  The first read asks every provider. Later reads retain known lanes via
  their read times even when quota-axi omits their entries. An omitted lane
  has no routing evidence but must still be polled when its interval allows.
  */
    private plan(nowMs: number): QuotaPollPlan | null {
        if (this.current === null) return { providers: null, deferred: new Set() };
        const known = new Set([...this.current.providers.map((entry) => entry.provider), ...this.readAt.keys()]);
        if (known.size === 0) return { providers: null, deferred: new Set() };
        const deferred = new Set<string>();
        const due: string[] = [];
        for (const provider of known) {
            if (this.isWaiting(provider, nowMs)) deferred.add(provider);
            else due.push(provider);
        }
        if (due.length === 0) return null;
        return { providers: deferred.size === 0 ? null : due, deferred };
    }

    /**
  The bound providers this read covers.
  */
    private boundProviders(plan: QuotaPollPlan): string[] {
        const covered = plan.providers;
        const bound = [...new Set([...Object.keys(CREDENTIAL_BINDINGS), ...Object.keys(this.credentials)])];
        return bound.filter((provider) => covered === null || covered.includes(provider));
    }

    /**
  Begin a read.

  The poll captures the credential of every bound provider this read covers
  before the read runs, so the report that comes back is bound to the
  credential that answered it. Opaque token bindings require the exact
  environment passed to the collector; an absent capture is not evidence.
  A credential that changed while the read ran produced a report about a
  credential the Runtime no longer holds, and that report is not evidence.
  */
    /**
  The report as last read, with waiting providers' entries carried.
  */
    private recordProviderRoutingEvidence(input: {
        readonly provider: string;
        readonly entry: QuotaAxiEntry;
        readonly reportTime: number;
        readonly nowMs: number;
    }): void {
        const refreshedAt = Date.parse(input.entry.state.refreshedAt ?? "");
        if (Number.isFinite(refreshedAt) && refreshedAt > input.nowMs) return;
        const observedAt = Math.min(input.nowMs, input.reportTime, Number.isFinite(refreshedAt) ? refreshedAt : input.nowMs);
        if (input.nowMs - observedAt > QUOTA_ROUTING_MAX_AGE_MS) return;
        const prior = this.routingEvidence.get(input.provider) ?? [];
        const observations = new Map(prior.map((item) => [observationScope(item), item]));
        for (const scope of routingAvailabilities(input.entry)) {
            if (!isAuthoritativeQuotaScope(input.entry, scope)) continue;
            const old = observations.get(scope.scope);
            if (old && observedAt < old.observedAt) continue;
            observations.set(scope.scope, {
                observedAt,
                entry: {
                    ...input.entry,
                    quotaSemantics: {
                        status: input.entry.quotaSemantics?.status ?? "unknown",
                        ...input.entry.quotaSemantics,
                        effectiveAvailability: [scope]
                    }
                }
            });
        }
        this.routingEvidence.set(input.provider, observations.values().toArray());
    }

    private acceptReport(
        next: QuotaAxiReport,
        plan: QuotaPollPlan,
        credentials: ReadonlyMap<string, ProviderCredential | null>,
        receiptAtStart: ReadonlyMap<string, number>,
        nowMs: number
    ): void {
        if (!isQuotaAxiReport(next)) throw new Error("Invalid quota-axi report.");
        // A selective collector call has authority only over its requested
        // lanes. A cached or extraneous row cannot reset a deferred vendor's
        // retry deadline, bind its credential, or replace its routing evidence.
        const requested = plan.providers;
        // A successor may publish a receipt for a covered lane while this
        // subprocess is collecting. Its later receipt could precede our
        // completion but follow our vendor observation. Do not replace it
        // with an overlapping, ambiguously ordered response or omission.
        const synchronized = new Set(this.readAt.keys().filter((provider) => this.readAt.get(provider) !== receiptAtStart.get(provider)));
        const isCovered = (provider: string): boolean => (requested === null || requested.includes(provider)) && !synchronized.has(provider);
        const accepted = { ...next, providers: next.providers.filter((entry) => isCovered(entry.provider)) };
        // A trustworthy local receipt clock can move backwards. Previously
        // observed evidence ahead of that clock is not a valid observation,
        // even if the new collector read did not resolve that quota scope.
        for (const [provider, observations] of this.routingEvidence) {
            const valid = observations.filter((item) => item.observedAt <= nowMs);
            if (valid.length !== observations.length) this.routingEvidence.set(provider, valid);
        }
        const reportTime = Date.parse(accepted.generatedAt);
        const providerNames = new Set(accepted.providers.map((entry) => entry.provider));
        for (const provider of providerNames) {
            this.readAt.set(provider, nowMs);
            const route = provider === "agy" ? "antigravity-gemini" : provider;
            const rawEntry = quotaEntryForCandidate(accepted, route);
            if (!rawEntry) {
                // Ambiguous or changed credential selection must not inherit a block.
                this.invalidateEvidence(provider);
                continue;
            }
            if (!this.bindEvidence(provider, rawEntry, credentials.get(provider) ?? null)) continue;
            const entry = publicQuotaEntry(rawEntry);
            if (!isFreshQuotaEntry(entry) || !Number.isFinite(reportTime) || reportTime > nowMs) continue;
            this.recordProviderRoutingEvidence({ provider, entry, reportTime, nowMs });
        }
        const previous = this.current;
        const publicReport = {
            ...accepted,
            providers: accepted.providers.map(publicQuotaEntry)
        };
        // Only a covered lane omitted by the collector is no longer evidence.
        // A shared-state update may have introduced a lane after this read was planned.
        const updated = new Set(accepted.providers.map((entry) => entry.provider));
        const previouslyKnown = new Set([
            ...(previous?.providers.map((entry) => entry.provider) ?? []),
            ...this.routingEvidence.keys(),
            ...this.readAt.keys()
        ]);
        for (const provider of previouslyKnown) {
            if (updated.has(provider) || !isCovered(provider)) {
                continue;
            }

            this.invalidateEvidence(provider);
            this.readAt.set(provider, nowMs);
        }
        if (previous === null || (requested === null && synchronized.size === 0)) {
            this.current = publicReport;
            return;
        }
        const carried = previous.providers.filter((entry) => !isCovered(entry.provider));
        this.current = {
            ...publicReport,
            providers: [...publicReport.providers, ...carried]
        };
    }

    private restoreCredentialGenerations(credentialGenerations: unknown): void {
        if (credentialGenerations === null || typeof credentialGenerations !== "object") return;
        for (const [provider, generation] of Object.entries(credentialGenerations)) {
            const binding = this.bindingFor(provider);
            if (binding !== null && binding !== "display_only" && typeof generation === "string" && CREDENTIAL_GENERATION.test(generation)) {
                this.boundGenerations.set(provider, generation);
            }
        }
    }

    private restoreReadAt(readAt: unknown): void {
        if (readAt === null || typeof readAt !== "object") return;
        for (const [provider, at] of Object.entries(readAt)) {
            if (typeof at === "number" && Number.isFinite(at)) this.readAt.set(provider, at);
        }
    }

    private restoreRoutingEvidence(report: QuotaAxiReport, routingEvidence: unknown, nowMs: number): void {
        if (!routingEvidence || typeof routingEvidence !== "object") return;
        for (const [provider, observations] of Object.entries(routingEvidence)) {
            const route = provider === "agy" ? "antigravity-gemini" : provider;
            const binding = this.bindingFor(provider);
            if (
                binding === "display_only" ||
                quotaEntryForCandidate(report, route) === null ||
                !Array.isArray(observations) ||
                (binding !== null && !this.boundGenerations.has(provider))
            )
                continue;
            const valid = observations.filter((observation: RoutingQuotaObservation) => {
                if (
                    !observation ||
                    typeof observation !== "object" ||
                    !Number.isFinite(observation.observedAt) ||
                    observation.observedAt > nowMs ||
                    observation.entry?.provider !== provider ||
                    !isQuotaAxiProvider(observation.entry) ||
                    !isFreshQuotaEntry(observation.entry)
                )
                    return false;
                const scopes = observation.entry.quotaSemantics?.effectiveAvailability;
                return Array.isArray(scopes) && scopes.length === 1 && isAuthoritativeQuotaScope(observation.entry, scopes[0]!);
            });
            this.routingEvidence.set(
                provider,
                valid.map((item) => ({
                    ...item,
                    entry: publicQuotaEntry(item.entry)
                }))
            );
        }
    }

    get report(): QuotaAxiReport | null {
        return this.current;
    }

    beginRead(nowMs: number, collectorEnvironment?: NodeJS.ProcessEnv): QuotaPollRead | null {
        const plan = this.plan(nowMs);
        if (plan === null) return null;
        const credentials = new Map<string, ProviderCredential | null>();
        for (const provider of this.boundProviders(plan)) {
            const binding = this.bindingFor(provider);
            if (binding === "display_only") continue;
            const credential = binding?.collectorCredential
                ? collectorEnvironment === undefined
                    ? null
                    : binding.collectorCredential(collectorEnvironment)
                : (binding?.credential() ?? null);
            credentials.set(provider, credential);
        }
        const receiptAtStart = new Map(this.readAt);
        return {
            plan,
            accept: (report, at) => this.acceptReport(report, plan, credentials, receiptAtStart, at)
        };
    }

    /**
  Take the report a read produced: the providers that were read, plus the
  carried entries of the ones that were deferred.
  */
    /**
    The routing evidence one provider's fresh quota entry contributes.
    */
    exclusion(candidate: { provider: string; model: string }, now = Date.now()): CandidateQuotaExclusion | null {
        const identity = candidate.provider.startsWith("antigravity-") ? "agy" : candidate.provider;
        const binding = this.bindingFor(identity);
        if (binding === "display_only") return null;
        const observations = this.routingEvidence.get(identity) ?? [];
        if (observations.length === 0) return null;
        for (const observation of observations) {
            const exclusion = candidateQuotaExclusion(observation.entry, candidate, observation.observedAt, now, QUOTA_ROUTING_MAX_AGE_MS);
            if (exclusion) {
                // Resolve credentials only when a quota scope would actually refuse
                // this candidate. Healthy readings need no synchronous secret lookup.
                if (binding !== null) {
                    const bound = this.boundGenerations.get(identity);
                    if (bound === undefined || binding.credential()?.generation !== bound) return null;
                }
                return exclusion;
            }
        }
        return null;
    }

    persistenceSnapshot(): QuotaPollPersistence {
        return {
            report: this.current,
            readAt: Object.fromEntries(this.readAt),
            routingEvidence: Object.fromEntries(this.routingEvidence),
            ...(this.boundGenerations.size > 0 && {
                credentialGenerations: Object.fromEntries(this.boundGenerations)
            })
        };
    }

    /**
  Restore a persisted record. A malformed record is discarded whole: the
  poll then starts with a full read, as a first start does.
  */
    restore(value: unknown, nowMs = Date.now()): boolean {
        this.current = null;
        this.readAt.clear();
        this.routingEvidence.clear();
        this.boundGenerations.clear();
        if (value === null || typeof value !== "object") return false;
        const { report, readAt, routingEvidence, credentialGenerations } = value as Partial<QuotaPollPersistence>;
        if (!isQuotaAxiReport(report)) return false;
        this.current = {
            ...report,
            providers: report.providers.map(publicQuotaEntry)
        };
        this.restoreCredentialGenerations(credentialGenerations);
        this.restoreReadAt(readAt);
        this.restoreRoutingEvidence(report, routingEvidence, nowMs);
        return true;
    }
}

/**
The router process's quota poll.
*/
export const QUOTA_POLL = new QuotaPoll();

function hasExactDefaultQuotaLane(entry: QuotaAxiEntry): boolean {
    return (
        entry.accountKeys?.length === 1 && entry.accountKeys[0] === "default" && (entry.accountKey === undefined || entry.accountKey === "default")
    );
}

/**
Keep an active vendor retry deadline when a backward-clock ambiguity makes
the losing snapshot's read order unknowable. Only the exact same credential
lane may contribute it; its quota windows and verdict remain untrusted.
*/
function mergedQuotaRows(
    selected: QuotaPollPersistence,
    discarded: QuotaPollPersistence,
    provider: string,
    route: string,
    nowMs: number
): readonly QuotaAxiEntry[] {
    const rows = selected.report!.providers.filter((entry) => entry.provider === provider);
    const discardedAt = discarded.readAt[provider];
    if (discardedAt === undefined || discardedAt <= nowMs) return rows;
    const selectedLane = quotaEntryForCandidate(selected.report, route);
    const discardedLane = quotaEntryForCandidate(discarded.report, route);
    if (!selectedLane || !discardedLane || !isRetryPending(discardedLane, nowMs)) return rows;

    const selectedGeneration = selected.credentialGenerations?.[provider];
    const binding = CREDENTIAL_BINDINGS[provider];
    if (binding !== undefined && binding !== "display_only") {
        if (selectedGeneration === undefined || selectedGeneration !== discarded.credentialGenerations?.[provider]) return rows;
    } else if (!hasExactDefaultQuotaLane(selectedLane) || !hasExactDefaultQuotaLane(discardedLane)) {
        // Membership of an aggregate row or a legacy keyless fixture cannot
        // attest the same unbound collector lane across snapshots.
        return rows;
    }
    const retryAfter = discardedLane.state.retryAfter!;
    if (Date.parse(selectedLane.state.retryAfter ?? "") >= Date.parse(retryAfter)) return rows;
    return rows.map((entry) => (entry === selectedLane ? { ...entry, state: { ...entry.state, retryAfter } } : entry));
}

/**
Join worker-generation snapshots by individual vendor read time, not the
aggregate generatedAt (which also advances when another vendor is read).
A retiring worker may never replace a newer vendor observation.
*/
export function mergeQuotaPollPersistence(current: unknown, incoming: unknown, nowMs = Date.now()): QuotaPollPersistence | null {
    const left = new QuotaPoll();
    const right = new QuotaPoll();
    const hasLeft = left.restore(current, nowMs);
    const hasRight = right.restore(incoming, nowMs);
    if (!hasRight) return hasLeft ? left.persistenceSnapshot() : null;
    if (!hasLeft) return right.persistenceSnapshot();
    const a = left.persistenceSnapshot();
    const b = right.persistenceSnapshot();
    const reportA = a.report!;
    const reportB = b.report!;
    const providers = new Set([
        ...reportA.providers.map((entry) => entry.provider),
        ...reportB.providers.map((entry) => entry.provider),
        ...Object.keys(a.readAt),
        ...Object.keys(b.readAt)
    ]);
    const entries: QuotaAxiEntry[] = [];
    const readAt: Record<string, number> = {};
    const routingEvidence: Record<string, readonly RoutingQuotaObservation[]> = {};
    const credentialGenerations: Record<string, string> = {};
    const mergeProvider = (provider: string): void => {
        const oldAt = a.readAt[provider];
        const newAt = b.readAt[provider];
        const oldValid = oldAt !== undefined && oldAt <= nowMs ? oldAt : -Infinity;
        const newValid = newAt !== undefined && newAt <= nowMs ? newAt : -Infinity;
        const hasValidTime = oldValid !== -Infinity || newValid !== -Infinity;
        // With no trustworthy elapsed time, retain a known row (including its
        // vendor retry deadline) using the existing retained ordering.
        const isIncoming = hasValidTime ? newValid > oldValid : (newAt ?? -Infinity) > (oldAt ?? -Infinity);
        const selected = isIncoming ? b : a;
        const discarded = isIncoming ? a : b;
        const route = provider === "agy" ? "antigravity-gemini" : provider;
        entries.push(...mergedQuotaRows(selected, discarded, provider, route, nowMs));
        // Retain the observed timestamp as a known-lane marker if neither
        // snapshot can establish elapsed time; it never outranks a valid
        // corrected read and isWaiting refuses its future age.
        const time = selected.readAt[provider] ?? (selected === a ? newAt : oldAt);
        if (time !== undefined) readAt[provider] = time;
        if (quotaEntryForCandidate(selected.report, route) === null) return;
        const bound = selected.credentialGenerations?.[provider];
        if (bound !== undefined) credentialGenerations[provider] = bound;
        // Never resurrect discarded evidence from a losing generation. Only a
        // proven matching credential permits cross-snapshot scope merging.
        const isSameBinding = bound !== undefined && a.credentialGenerations?.[provider] === b.credentialGenerations?.[provider];
        const observations = new Map<string, RoutingQuotaObservation>();
        const sources = isSameBinding ? [selected, selected === a ? b : a] : [selected];
        const evidenceItems = sources.flatMap((snapshot) => snapshot.routingEvidence?.[provider] ?? []);
        for (const item of evidenceItems) {
            const scope = observationScope(item);
            const prior = observations.get(scope);
            if (!prior || item.observedAt > prior.observedAt) observations.set(scope, item);
        }
        routingEvidence[provider] = observations.values().toArray();
    };
    for (const provider of providers) {
        mergeProvider(provider);
    }
    const reportATime = Date.parse(reportA.generatedAt);
    const reportBTime = Date.parse(reportB.generatedAt);
    const reportAValid = reportATime <= nowMs ? reportATime : -Infinity;
    const reportBValid = reportBTime <= nowMs ? reportBTime : -Infinity;
    const latest = reportBValid > reportAValid ? reportB : reportA;
    return {
        report: { ...latest, providers: entries },
        readAt,
        routingEvidence,
        ...(Object.keys(credentialGenerations).length > 0 && {
            credentialGenerations
        })
    };
}

/**
Execute one quota-axi subprocess poll tick for its explicit owner and record the accepted report.
*/
export async function runQuotaAxiPollRead(
    poll: QuotaPoll,
    signal: AbortSignal,
    onAccepted: () => void,
    run: typeof runCommand = runCommand
): Promise<void> {
    if (signal.aborted) return;
    const runtimePackageRoot = path.dirname(resolveRuntimePackageManifest(import.meta.dirname));
    const runtimeBinDirectory = path.join(runtimePackageRoot, "node_modules", ".bin");
    const quotaAxiExecutable = path.join(runtimeBinDirectory, "quota-axi");
    // quota-axi finds `agy` and `claude` on PATH; a launchd PATH names neither
    // install, so the Runtime adds the directories of the very files its bridges run.
    const cliDirectories = [findAgyBinary(process.env), findClaudeBinary(process.env)]
        .filter((executable) => executable !== null)
        .map((executable) => path.dirname(executable));
    const collectorEnvironment = claudeQuotaAxiEnvironment({
        ...process.env,
        PATH: [runtimeBinDirectory, path.dirname(process.execPath), ...cliDirectories, process.env.PATH].filter(Boolean).join(path.delimiter)
    });
    const read = poll.beginRead(Date.now(), collectorEnvironment);
    if (read === null) return;

    const outcome = await run(quotaAxiExecutable, quotaAxiArguments(read.plan), {
        cwd: runtimePackageRoot,
        env: collectorEnvironment,
        signal,
        timeoutMs: QUOTA_COLLECTOR_TIMEOUT_MS,
        // Let the collector terminate its own detached native probe first.
        killGraceMs: QUOTA_COLLECTOR_KILL_GRACE_MS
    });
    // A normal or partial-success exit can win the process cancellation
    // race. A closing owner may not publish that late receipt.
    if (signal.aborted) return;
    if (outcome.failure === "timeout") throw new Error("quota-axi read timed out.");
    if (outcome.status === null) throw new Error("quota-axi could not be read.");
    if (outcome.status !== 0 && outcome.status !== 1) throw new Error(`quota-axi exited with status ${outcome.status}.`);
    let report: QuotaAxiReport;
    try {
        report = JSON.parse(outcome.stdout) as QuotaAxiReport;
    } catch {
        // A parse error can quote unredacted audit output.
        throw new Error("quota-axi produced invalid JSON.");
    }
    read.accept(report, Date.now());
    onAccepted();
}
