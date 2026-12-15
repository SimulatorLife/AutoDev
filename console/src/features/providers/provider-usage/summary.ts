import { NOT_OBSERVED_STATUS } from "../../../components/status/StatusBadge.ts";
import type { UsageScopedPanelResponse } from "../../usage/usage-contract.ts";

type ProviderUsageSource = Extract<UsageScopedPanelResponse, { readonly scope: "provider-usage" }>["source"];
type AvailableProviderUsageSource = Extract<ProviderUsageSource, { readonly kind: "available" }>;

export type ProviderUsageSummary =
    | { readonly status: "not-configured" }
    | { readonly status: "unavailable" }
    | { readonly status: typeof NOT_OBSERVED_STATUS }
    | {
          readonly status: "observed";
          readonly attempts: number;
          readonly failures: number | null;
      };

/**
What the provider's usage panel shows.

The summary is the measured answer, and the pending state is the answer
that has not arrived yet. The pending state is its own state rather than
one of the summary's, because a panel that is still waiting must not look
like a panel that measured nothing: the summary's states are all claims
about what the source did or did not report, and none of them is a claim
about a read that has not happened.
*/
export type ProviderUsageReading = ProviderUsageSummary | { readonly status: "pending" };

function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function countForProvider(rows: readonly { readonly provider: string; readonly count: number }[] | null, provider: string): number | null {
    if (rows === null) return null;
    let count = 0;
    for (const row of rows) {
        if (!isNonNegativeSafeInteger(row.count)) return null;
        if (row.provider !== provider) continue;
        count += row.count;
        if (!Number.isSafeInteger(count)) return null;
    }
    return count;
}

/**
Provider detail may show only provider-attempt telemetry. Logical requests
can span multiple providers, so their totals must remain in the shared Usage
view instead of being attributed to this provider.
*/
export function summarizeProviderUsage(source: ProviderUsageSource, provider: string): ProviderUsageSummary {
    if (source.kind === "not-configured") return { status: "not-configured" };
    if (source.kind === "unavailable") return { status: "unavailable" };
    const attempts = countForProvider(source.attemptsByProvider, provider);
    if (attempts === null) return { status: NOT_OBSERVED_STATUS };
    return {
        status: "observed",
        attempts,
        failures: countForProvider(source.attemptErrorsByProvider, provider)
    };
}

export function providerUsagePath(provider: string): string {
    const parameters = new URLSearchParams({ range: "7D", provider });
    return `/usage?${parameters.toString()}`;
}
