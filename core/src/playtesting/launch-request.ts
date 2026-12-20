import type { WorkspaceVisualPlaytestLimits } from "../workspaces/visual-playtesting-contract.ts";
import type { PlaytestVisualPolicyId } from "./visual-decision.ts";

/**
Versioned, game-neutral request accepted by the single Runtime launch owner.
*/
export const PLAYTEST_LAUNCH_REQUEST_SCHEMA = "autodev-playtest-launch-v1" as const;

export const PLAYTEST_EXECUTION_MODES = ["autonomous-visual"] as const;

export type PlaytestExecutionMode = (typeof PLAYTEST_EXECUTION_MODES)[number];

/**
One launch request. Visual budgets may only reduce the operator-approved
target limits; Runtime remains authoritative at launch.
*/
export interface PlaytestLaunchRequest {
    readonly schema: typeof PLAYTEST_LAUNCH_REQUEST_SCHEMA;
    readonly mode: PlaytestExecutionMode;
    readonly workspaceId: string;
    /**
  Client-generated key, stable across uncertain acceptance retries.
  */
    readonly requestId: string;
    /**
  SHA-256 revision returned by the same server-authoritative preflight.
  */
    readonly capabilityRevision: string;
    readonly targetId: string;
    readonly policyId: PlaytestVisualPolicyId;
    readonly areasOfFocus: string | null;
    readonly limits: WorkspaceVisualPlaytestLimits;
}
