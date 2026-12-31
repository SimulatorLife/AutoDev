/**
Host integration helpers invoked after core runtime tree materialization:
LaunchAgent rendering, MiniMax Code profile reconciliation, and native session
enrollment for Claude Code, GitHub Copilot CLI and Antigravity.
*/
import path from "node:path";

import { findCopilotBinary, resolveCommandOnPath } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import { antigravityNativeSessionHooksPath, hasAntigravityHost, reconcileAntigravityNativeSessionHooks } from "./antigravity-native-session-hooks.ts";
import { claudeCodeHeadersHelperCommand, reconcileClaudeCodeTelemetry } from "./claude-code-telemetry.ts";
import { copilotNativeSessionHooksPath, reconcileCopilotNativeSessionHooks } from "./copilot-native-session-hooks.ts";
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

/**
Enroll Copilot CLI's standalone sessions through its user-level hook file.
*/
export function applyCopilotNativeSessionHooksIfInstalled(
    options: { readonly home: string; readonly codexHome: string; readonly materializeOnly: boolean },
    autodevHome: string
): void {
    const environment = { ...process.env, HOME: options.home };
    if (options.materializeOnly || findCopilotBinary(environment) === null) return;
    reconcileCopilotNativeSessionHooks(
        copilotNativeSessionHooksPath(options.home, environment),
        process.execPath,
        path.join(autodevHome, "src", "hooks", "native-session.ts"),
        options.codexHome
    );
}

/**
Enroll the sessions of Antigravity's app, CLI and IDE through the user-level
hook file they share.
*/
export function applyAntigravityNativeSessionHooksIfInstalled(
    options: { readonly home: string; readonly codexHome: string; readonly materializeOnly: boolean },
    autodevHome: string
): void {
    if (options.materializeOnly || !hasAntigravityHost(options.home)) return;
    reconcileAntigravityNativeSessionHooks(antigravityNativeSessionHooksPath(options.home), {
        nodeExecutable: process.execPath,
        scriptPath: path.join(autodevHome, "src", "hooks", "native-session.ts"),
        codexHome: options.codexHome
    });
}
