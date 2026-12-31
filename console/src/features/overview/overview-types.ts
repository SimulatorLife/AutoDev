import type {
    ControlApiLiveAgentCounts,
    ControlApiQualificationResponse,
    QuotaExhaustionEvidence,
    UsageActiveSessions,
    UsageMetricsData
} from "@simulatorlife/autodev-core";

import type { McpLiveProjection } from "../../components/mcp-live/mcp-live-projection.ts";
import type { RuntimeLiveProjection } from "../../components/runtime-live/runtime-live-projection.ts";

/**
One source's outcome. Only `ok` carries data; the others carry why not.
*/
export type OverviewRead<T> =
    | { readonly status: "ok"; readonly data: T }
    | {
          readonly status: "not-configured" | "unavailable";
          readonly code: string;
          readonly message: string;
      };

export interface OverviewLiveActivity {
    readonly activeSessions: UsageActiveSessions;
    /**
  `null`: the Runtime registered no agent-activity source.
  */
    readonly liveAgents: ControlApiLiveAgentCounts | null;
}

export interface OverviewProviderVerdicts {
    readonly total: number;
    readonly ready: number;
    /**
  Count of primary Runtime quota-blocked verdicts; null when managed
  allocation quota coverage is absent or incomplete.
  */
    readonly quotaExhausted: number | null;
    /**
  Independent count of configured providers with a fresh exhausted quota
  report, including reports that do not establish managed route readiness.
  */
    readonly quotaReportedExhausted: number | null;
    readonly notObserved: number;
    /**
  Failing health or cooldown, excluding quota exhaustion.
  */
    readonly unavailable: number;
    /**
  Disabled, unrouted, missing credential or signed out.
  */
    readonly needsAttention: number;
    /**
  Quality of the collector evidence behind `quotaReportedExhausted`.
  */
    readonly quotaEvidence: QuotaExhaustionEvidence;
}

interface OverviewFailingSession {
    readonly id: string;
    readonly lastWrite: string;
    readonly toolFailures: number | null;
    readonly routerFailures: number | null;
}

export interface OverviewFailures {
    readonly scannedSessions: number;
    readonly scanLimit: number;
    readonly toolFailureSessionsObserved: number;
    readonly routerFailureSessionsObserved: number;
    readonly failureSessionsObserved: number;
    readonly toolFailures: number | null;
    readonly routerFailures: number | null;
    readonly failingSessions: readonly OverviewFailingSession[];
    readonly failingSessionCount: number | null;
}

export interface OverviewData {
    readonly liveActivity: OverviewRead<OverviewLiveActivity>;
    /**
    The Runtime's live projection, when the live-activity read produced one.

    The browser polls this projection for the live counts, so the page
    seeds the shared live path with the very reading it rendered from
    rather than with a second one.
    */
    readonly liveProjection?: RuntimeLiveProjection | undefined;
    /**
    The gateway's published observation, when it could be read. It carries the
    commands running now, and seeds the poll that keeps them current.
    */
    readonly mcpLiveProjection?: McpLiveProjection | undefined;
    readonly providers: OverviewRead<OverviewProviderVerdicts>;
    readonly failures: OverviewRead<OverviewFailures>;
    readonly telemetry: OverviewRead<UsageMetricsData>;
    readonly qualification: OverviewRead<ControlApiQualificationResponse>;
}
