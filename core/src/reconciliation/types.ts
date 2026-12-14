import type { z } from "zod";

import type {
    convergenceStatusSchema,
    operationHistoryEntrySchema,
    reconciliationDiffSchema,
    reconciliationStatusSchema,
    reconciliationViewSchema
} from "../control-api/shared.ts";

/**
Infrastructure-independent reconciliation contract shared by every Control
API mutation that observes desired vs. actual runtime state.

The contract deliberately mirrors the durable fields listed in
`docs/autodev-console-target-state.md` section 5 "Control plane":
desired state, actual state, desired generation, observed generation,
diff, convergence status (`converged` | `pending` | `error` |
`not-observed`), last apply, last observation, last error, and a bounded
operation history.

The rule derivations in `./rules.ts` are pure and infrastructure-free so
they can be exercised in unit tests without touching disk, the network,
the router, or the Control API. Runtime and Data layers construct
evidence and feed it through these rules; Console renders the resulting
status.
*/

/**
Convergence status of a desired-state mutation against observed reality.
*/
export type ConvergenceStatus = z.infer<typeof convergenceStatusSchema>;

/**
Bounded redacted diff summary that a Control API mutation surfaces. No
raw prompt text, tokens, or request bodies ever travel through this
shape; it is safe to expose on Console detail pages and to write into
audit sinks.
*/
export type ReconciliationDiff = z.infer<typeof reconciliationDiffSchema>;

export interface ReconciliationEvidence {
    /**
  Hash or compact identifier the operator-facing mutation produced. This
  is the desired generation: "what did we ask the runtime to apply?"
  */
    readonly desiredGeneration: string | null;
    /**
  Hash or compact identifier the runtime actually observed after the
  apply (e.g. generated projection file content hash, effective routing
  policy state). `null` when the runtime has not yet observed the new
  generation.
  */
    readonly observedGeneration: string | null;
    /**
  RFC3339 timestamp of the most recent successful apply.
  */
    readonly lastApplyAt: string | null;
    /**
  RFC3339 timestamp of the most recent runtime observation.
  */
    readonly lastObservationAt: string | null;
    /**
  Bounded redacted error message; never the raw stack or body.
  */
    readonly lastError: string | null;
}

/**
Derived reconciliation status whose human-readable explanation Console can
render alongside the convergence badge.
*/
export type ReconciliationStatus = z.infer<typeof reconciliationStatusSchema>;

/**
A single bounded, redacted entry in the operation history. Body content
(raw prompt text, tokens, request bodies) is intentionally absent so the
history is safe to surface on every Console page and so it never carries
sensitive material into audit/telemetry sinks.
*/
export type OperationHistoryEntry = z.infer<typeof operationHistoryEntrySchema>;

/**
Reconciliation bundle exposed on every read and mutation response. The
runtime fills the evidence and the Console renders the derived `status`
alongside the bounded `history`.
*/
export type ReconciliationView = z.infer<typeof reconciliationViewSchema>;

export const OPERATION_HISTORY_LIMIT = 10;
