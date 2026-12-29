/**
The unified session diagnostics engine.

`@simulatorlife/autodev-core` owns the contract and the text rendering;
this module owns the reading of the evidence: the Codex rollouts, the
router's rotated logs, the hook log and the live runtime.
Readers use Core's `isRecord` to recognize keyed objects and validate the
fields they consume locally.

The Control API and Runtime CLI read evidence through this engine. The
repository-only AutoDev MCP reads the authenticated Control API report, and
the session-diagnostics skill uses that MCP surface.
*/

export * from "./change-attribution.ts";
export * from "./codex-native-rollout.ts";
export * from "./fleet-scan.ts";
export * from "./hook-denials.ts";
export * from "./live-context.ts";
export * from "./rollout-discovery.ts";
export * from "./router-events.ts";
export * from "./scoped-codex-rollout.ts";
export * from "./session-report.ts";
export * from "./session-search.ts";
export * from "./thread-tracer.ts";
