/**
The canonical shape of the quota-axi report.

quota-axi owns quota *collection* and the meaning of the report it
publishes. The Runtime publishes that report unchanged, and the Console
renders it unchanged. What this module owns is the one place the report's
*structure* is described, so that a report crossing a process or network
boundary is checked against the same contract everywhere instead of being
accepted as "an object".

The schema is deliberately tolerant of quota-axi's own additions: it
describes the fields AutoDev reads and lets unknown fields through, because
quota-axi may publish more detail in a later release and the Runtime must
not reject a report it does not understand. It is strict about the fields
AutoDev *does* read, because a malformed window or a missing state turns a
routing decision into a guess.

quota-axi publishes no runtime validator of its own -- only TypeScript
types -- so this schema is the structural contract for the report those
types describe.
*/

import { z } from "zod";

/**
One metered window a vendor reports.

quota-axi names the window's period in `kind`, so a consumer derives "5h"
or "weekly" from the field rather than from the window id's spelling.
*/
export const quotaAxiWindowSchema = z
    .looseObject({
        id: z.string().min(1),
        label: z.string(),
        kind: z.enum(["session", "weekly", "monthly", "model", "credits", "unknown"]),
        percentUsed: z.number().optional(),
        percentRemaining: z.number().optional(),
        shareOf: z.string().optional(),
        startsAt: z.string().optional(),
        resetsAt: z.string().optional(),
        resetText: z.string().optional(),
        windowSeconds: z.number().optional()
    })
    .readonly();

/**
The effective runway of one scope: what the bounding windows say about how
long the scope remains usable.
*/
export const quotaAxiRunwaySchema = z
    .looseObject({
        status: z.enum(["exhausted_now", "projected_exhaustion", "through_reset", "unknown"]),
        usableRunwaySeconds: z.number().optional(),
        projectedExhaustedAt: z.string().optional(),
        limitingWindowId: z.string().optional(),
        projectionConfidence: z.enum(["early", "established"]).optional(),
        unmeasurableWindowIds: z.array(z.string()).readonly().optional()
    })
    .readonly();

/**
One scope's availability, derived by quota-axi from the windows that bound
it. `boundedBy` names those windows; the runway names the one that decides
the scope.
*/
/**
The two window sets a scope is bounded by disagree.
*/
const quotaAxiBoundConflictSchema = z
    .looseObject({
        exhaustedWindowIds: z.array(z.string()).readonly(),
        liveWindowIds: z.array(z.string()).readonly()
    })
    .readonly();

/**
What quota-axi derived about a scope's selection priority.
*/
const quotaAxiSelectionSchema = z
    .looseObject({
        status: z.enum(["known", "unknown"]),
        spendPriority: z.number().optional(),
        unmeasurableWindowIds: z.array(z.string()).readonly().optional()
    })
    .readonly();

export const quotaAxiAvailabilitySchema = z
    .looseObject({
        scope: z.string().min(1),
        status: z.enum(["known", "unknown"]),
        effectivePercentRemaining: z.number().optional(),
        boundedBy: z.array(z.string()).readonly(),
        limitingWindowIds: z.array(z.string()).readonly().optional(),
        boundConflict: quotaAxiBoundConflictSchema.optional(),
        runway: quotaAxiRunwaySchema.optional(),
        selection: quotaAxiSelectionSchema.optional()
    })
    .readonly();

/**
The derived meaning quota-axi attaches to one provider's windows.
*/
export const quotaAxiSemanticsSchema = z
    .looseObject({
        status: z.enum(["known", "partial", "unknown"]),
        description: z.string().optional(),
        effectiveAvailability: z.array(quotaAxiAvailabilitySchema).readonly(),
        unresolvedWindowIds: z.array(z.string()).readonly().optional()
    })
    .readonly();

/**
How the last read of one provider went, and when to try again.
*/
export const quotaAxiProviderStateSchema = z
    .looseObject({
        status: z.enum(["fresh", "stale", "unavailable", "auth_required", "rate_limited", "error"]),
        stale: z.boolean(),
        refreshedAt: z.string().optional(),
        error: z.string().optional(),
        retryAfter: z.string().optional(),
        authStatus: z.enum(["usable", "expired_refreshable", "unusable"]).optional(),
        reason: z.enum(["keychain_access_required", "credentials_expired", "inference_opt_in_required", "usage_not_yet_reported"]).optional(),
        remedyCommand: z.string().optional(),
        untrustedWindowIds: z.array(z.string()).readonly().optional()
    })
    .readonly();

/**
One provider's quota row.
*/
export const quotaAxiProviderSchema = z
    .looseObject({
        provider: z.string().min(1),
        accountKey: z.string().optional(),
        accountKeys: z.array(z.string()).readonly().optional(),
        label: z.string().optional(),
        source: z.string().optional(),
        plan: z.string().optional(),
        windows: z.array(quotaAxiWindowSchema).readonly(),
        quotaSemantics: quotaAxiSemanticsSchema.optional(),
        state: quotaAxiProviderStateSchema
    })
    .readonly();

/**
The whole report quota-axi publishes.
*/
export const quotaAxiReportSchema = z
    .looseObject({
        generatedAt: z.string().min(1),
        schemaVersion: z.number().int(),
        providers: z.array(quotaAxiProviderSchema).readonly(),
        help: z.array(z.string()).readonly().optional()
    })
    .readonly();

export type QuotaAxiWindow = z.infer<typeof quotaAxiWindowSchema>;
export type QuotaAxiRunway = z.infer<typeof quotaAxiRunwaySchema>;
export type QuotaAxiAvailability = z.infer<typeof quotaAxiAvailabilitySchema>;
export type QuotaAxiSemantics = z.infer<typeof quotaAxiSemanticsSchema>;
export type QuotaAxiProviderState = z.infer<typeof quotaAxiProviderStateSchema>;
export type QuotaAxiProvider = z.infer<typeof quotaAxiProviderSchema>;
export type QuotaAxiReport = z.infer<typeof quotaAxiReportSchema>;

/**
Whether a value is a quota-axi report AutoDev can read.

This is the one check every boundary that carries a report applies, so a
report that reached the Runtime as something else is refused rather than
read field by field until it happens to fail.
*/
export function isQuotaAxiReport(value: unknown): value is QuotaAxiReport {
    return quotaAxiReportSchema.safeParse(value).success;
}

/**
Whether a value is one provider's quota row as AutoDev can read it.

A boundary that carries a single row -- the routing evidence a persisted
poll keeps for one provider -- checks the row against the row's own contract
rather than against the whole report it came from.
*/
export function isQuotaAxiProvider(value: unknown): value is QuotaAxiProvider {
    return quotaAxiProviderSchema.safeParse(value).success;
}

/**
The public tier of one provider's quota row.

quota-axi's `--full` reading carries an audit tier -- the account identity,
the locator and the source attempts -- which AutoDev uses to bind the
evidence to a credential and then does not publish; its ordinary JSON tier
omits them. Removing them here is the one definition of what the public
report leaves out, so the publisher and every consumer that compares against
it agree instead of each naming the fields for itself.
*/
export function publicQuotaEntry(entry: QuotaAxiProvider): QuotaAxiProvider {
    const { account: _account, accountLocator: _accountLocator, attempts: _attempts, source: _source, ...publicEntry } = entry;
    const { sourcesTried: _sourcesTried, ...state } = entry.state;
    return { ...publicEntry, state };
}
