/**
Host integration helpers invoked after core runtime tree materialization:
LaunchAgent rendering, command catalogue approval, MiniMax Code profile
reconciliation, and Claude Code native telemetry enrollment.
*/
import path from "node:path";

import { resolveCommandOnPath } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import { claudeCodeHeadersHelperCommand, reconcileClaudeCodeTelemetry } from "./claude-code-telemetry.ts";
import { applyCommandCatalogueApproval, pendingCommandCatalogueMessage } from "./command-catalogue-approval.ts";
import { type LaunchAgentPaths, renderLaunchAgent, resolveLaunchAgentValues } from "./macos/launchagent.ts";
import { reconcileMcodeProfiles } from "./mcode-profile.ts";

/**
Render AutoDev's LaunchAgent plists into the user's `LaunchAgents` directory.
*/
export function renderLaunchAgentsFor(paths: LaunchAgentPaths, labels: readonly string[]): void {
    const values = resolveLaunchAgentValues(paths);
    for (const label of labels)
        renderLaunchAgent(
            path.join(paths.repositoryRoot, `config/launchagents/${label}.plist`),
            path.join(paths.home, "Library", "LaunchAgents", `${label}.plist`),
            values
        );
}

/**
Install the approved command catalogue in every Runtime home that runs a
Commands MCP: the AutoDev home serves provider sessions, the Codex home the
ChatGPT gateway. It lives beside the execution contract, in the Runtime's own
configuration, outside every workspace. The checkout's copy is only a
proposal: it replaces the approved one only when the operator approved exactly
that revision (`command-catalogue-approval.ts`).
*/
export function approveCommandCatalogue(
    options: { readonly repositoryRoot: string; readonly approvedCommandCatalogue?: string | undefined },
    runtimeHomes: readonly string[]
): void {
    const pending = Array.from(new Set(runtimeHomes.map((home) => path.resolve(home))), (home) =>
        applyCommandCatalogueApproval(options.repositoryRoot, home, {
            approvedDigest: options.approvedCommandCatalogue
        })
    ).filter((approval) => approval.state === "pending");
    for (const approval of pending) writeErrorLine(pendingCommandCatalogueMessage(approval));
}

/**
Materialize MiniMax Code provider profiles and enroll the operator's profile.
*/
export function applyMcodeProfiles(options: { readonly repositoryRoot: string; readonly autodevHome: string; readonly home: string }): void {
    const mcode = reconcileMcodeProfiles(options);
    for (const conflict of mcode.operator.conflicts) writeLine(`MiniMax Code operator profile not fully enrolled: ${conflict}`);
}

/**
Enable Claude Code's native OTel exporter in the operator's user settings,
so standalone Claude Code sessions report to OpenLIT themselves.
*/
export function applyClaudeCodeTelemetryIfInstalled(
    options: { readonly home: string; readonly materializeOnly: boolean },
    autodevHome: string
): void {
    if (options.materializeOnly || resolveCommandOnPath("claude") === null) return;
    const conflicts = reconcileClaudeCodeTelemetry(path.join(options.home, ".claude", "settings.json"), claudeCodeHeadersHelperCommand(autodevHome));
    for (const conflict of conflicts) writeLine(`Claude Code native telemetry left as the operator configured it: ${conflict}`);
}
