/**
The installed-state checks that read the machine outside the Runtime tree, and
the paths and reporter they share with the rest of the install check.

These checks ask what the operator's machine already provides -- the tools
AutoDev drives and the profiles those tools read -- so they own the imports
for every external tool rather than the install check that orchestrates them.
*/
import { existsSync } from "node:fs";
import path from "node:path";

import { type ExecutionContractWriteInput, isExecutionContractCurrent } from "@simulatorlife/autodev-runtime/config";
import { MCODE_MANAGED_REGION, mcodeManagedProfileDirectory } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { autodevHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { findAgyBinary, findCopilotBinary, resolveCommandOnPath } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";

import { catalogueDigest } from "../mcp/commands-main.ts";
import { antigravityNativeSessionHooksDrift, antigravityNativeSessionHooksPath, hasAntigravityHost } from "./antigravity-native-session-hooks.ts";
import { antigravitySkillsStatus, missingAntigravityPermissions } from "./antigravity-settings.ts";
import { claudeCodeHeadersHelperCommand, claudeCodeTelemetryDrift } from "./claude-code-telemetry.ts";
import { claudeDesktopMcpCheck } from "./claude-desktop-mcp.ts";
import { installedCommandCatalogueDigest, installedCommandCataloguePath, readCheckoutCommandCatalogue } from "./command-catalogue-install.ts";
import { copilotNativeSessionHooksDrift, copilotNativeSessionHooksPath } from "./copilot-native-session-hooks.ts";
import {
    checkAntigravity,
    checkCocoIndex,
    checkCodeGraphEngine,
    checkGitHubMcpServer,
    checkPlaywrightChromium,
    checkUv,
    resolveDependencyOptions
} from "./dependencies.ts";
import { isMcodeManagedRegionSignedIn, reconcileMcodeProfiles } from "./mcode-profile.ts";
import { preflightManagedToolchain } from "./toolchain-preflight.ts";

export interface RunInstallPaths {
    repositoryRoot: string;
    home: string;
    codexHome: string;
    hooks: string;
    userSkills: readonly string[];
    rules: string;
    prompts: string;
}

export function check(label: string, isConditionMet: boolean, failures: { value: number }): void {
    if (isConditionMet) writeLine(`ok ${label}`);
    else {
        writeLine(`missing-or-drifted ${label}`);
        failures.value = 1;
    }
}

/**
All consumers must enforce the same generated role permissions, not just the Codex copy.
*/
export function checkExecutionContracts(
    paths: RunInstallPaths,
    input: Omit<ExecutionContractWriteInput, "outputPath">,
    failures: { value: number }
): void {
    check("execution contract", isExecutionContractCurrent({ ...input, outputPath: input.contractPath }), failures);
    check(
        "installed execution contract",
        isExecutionContractCurrent({ ...input, outputPath: path.join(paths.codexHome, "config", "execution-contract.json") }),
        failures
    );
    const runtimeHome = autodevHome(process.env, paths.home);
    if (path.resolve(runtimeHome) !== path.resolve(paths.codexHome)) {
        check(
            "AutoDev Runtime execution contract",
            isExecutionContractCurrent({ ...input, outputPath: path.join(runtimeHome, "config", "execution-contract.json") }),
            failures
        );
    }
}

function isCommandAvailable(command: string): boolean {
    return resolveCommandOnPath(command) !== null;
}

/**
Claude Code's native exporter in the operator's user settings. Missing
managed keys are drift; an operator's own differing value is reported, not
failed, because the installer deliberately leaves it in place.
*/
export function checkClaudeCodeTelemetry(paths: RunInstallPaths, failures: { value: number }): void {
    if (!isCommandAvailable("claude")) return;
    const settingsPath = path.join(paths.home, ".claude", "settings.json");
    let drift: ReturnType<typeof claudeCodeTelemetryDrift>;
    try {
        drift = claudeCodeTelemetryDrift(settingsPath, claudeCodeHeadersHelperCommand(autodevHome(process.env, paths.home)));
    } catch {
        writeLine(`unreadable Claude Code settings ${settingsPath}`);
        failures.value = 1;
        return;
    }
    for (const conflict of drift.conflicts) writeLine(`Claude Code native telemetry left as the operator configured it: ${conflict}`);
    if (drift.missing.length > 0) {
        writeLine(`missing-or-drifted Claude Code native telemetry: ${drift.missing.join(", ")}`);
        failures.value = 1;
        return;
    }
    writeLine(`ok Claude Code native telemetry (${settingsPath})`);
}

function nativeSessionScript(paths: RunInstallPaths): string {
    return path.join(autodevHome({ ...process.env, HOME: paths.home }, paths.home), "src", "hooks", "native-session.ts");
}

function checkNativeSessionHooks(
    { host, hooksPath, readDrift }: { readonly host: string; readonly hooksPath: string; readonly readDrift: () => readonly string[] },
    failures: { value: number }
): void {
    let missing: readonly string[];
    try {
        missing = readDrift();
    } catch {
        writeLine(`unreadable ${host} hooks ${hooksPath}`);
        failures.value = 1;
        return;
    }
    if (missing.length > 0) {
        writeLine(`missing-or-drifted ${host} native session hooks: ${missing.join(", ")}`);
        failures.value = 1;
        return;
    }
    writeLine(`ok ${host} native session hooks (${hooksPath})`);
}

/**
Copilot CLI's AutoDev-owned user-level native session hooks.
*/
export function checkCopilotNativeSessionHooks(paths: RunInstallPaths, failures: { value: number }): void {
    const environment = { ...process.env, HOME: paths.home };
    if (!findCopilotBinary(environment)) return;
    const hooksPath = copilotNativeSessionHooksPath(paths.home, environment);
    const readDrift = () => copilotNativeSessionHooksDrift(hooksPath, process.execPath, nativeSessionScript(paths), paths.codexHome);
    checkNativeSessionHooks({ host: "GitHub Copilot CLI", hooksPath, readDrift }, failures);
}

/**
The AutoDev-owned entry in the hook file Antigravity's app, CLI and IDE share.
*/
export function checkAntigravityNativeSessionHooks(paths: RunInstallPaths, failures: { value: number }): void {
    if (!hasAntigravityHost(paths.home)) return;
    const hooksPath = antigravityNativeSessionHooksPath(paths.home);
    const command = { nodeExecutable: process.execPath, scriptPath: nativeSessionScript(paths), codexHome: paths.codexHome };
    checkNativeSessionHooks({ host: "Antigravity", hooksPath, readDrift: () => antigravityNativeSessionHooksDrift(hooksPath, command) }, failures);
}

/**
The Claude desktop app's own MCP configuration. The app does not read Claude
Code's file, so its registrations are projected by the installer and checked
here: a managed server that is absent or differs is drift, while a server the
operator configured themselves is reported and left in place.
*/
export function checkClaudeDesktopMcp(paths: RunInstallPaths, failures: { value: number }): void {
    const result = claudeDesktopMcpCheck({ home: paths.home, repositoryRoot: paths.repositoryRoot });
    if (!result.checked) return;
    for (const line of result.lines) writeLine(line);
    if (!result.ok) failures.value = 1;
}

export function checkAntigravityCli(paths: RunInstallPaths, failures: { value: number }): void {
    if (!findAgyBinary({ ...process.env, HOME: paths.home }) || process.env.AUTODEV_SKIP_AGY_MCP === "1") return;
    const home = paths.home;
    const settingsPath = path.join(home, ".gemini", "antigravity-cli", "settings.json");
    const readRoots = process.env.AUTODEV_AGY_READ_ROOTS?.split(":").filter(Boolean) ?? [paths.repositoryRoot];
    if (existsSync(settingsPath)) {
        const missing = missingAntigravityPermissions(settingsPath, readRoots, home, paths.repositoryRoot);
        if (missing.length > 0) {
            writeLine(`missing Antigravity CLI permission grants: ${missing.join(", ")}`);
            failures.value = 1;
        } else writeLine("ok Antigravity CLI permission grants (MCP and read_file)");
    } else {
        writeLine(`missing Antigravity CLI permission settings ${settingsPath}`);
        failures.value = 1;
    }
    const skillsPath = path.join(home, ".gemini", "config", "skills.json");
    const skillStatus = existsSync(skillsPath)
        ? antigravitySkillsStatus(skillsPath, path.join(paths.repositoryRoot, ".rulesync", "skills"), [
              path.join(paths.repositoryRoot, "agents/skills"),
              path.join(paths.repositoryRoot, "scripts/codex/skills")
          ])
        : { missing: true, stale: [] };
    check("Antigravity skills", !skillStatus.missing && skillStatus.stale.length === 0, failures);
}

/**
The Commands MCP serves the catalogue installed in each Runtime home. One that
differs from the checkout's is drift the next install repairs.
*/
export function checkCommandCatalogue(paths: RunInstallPaths, failures: { value: number }): void {
    let checkout: string;
    try {
        checkout = catalogueDigest(readCheckoutCommandCatalogue(paths.repositoryRoot));
    } catch (error) {
        writeLine(`invalid checkout command catalogue: ${errorMessage(error)}`);
        failures.value = 1;
        return;
    }
    const homes = new Set([path.resolve(paths.codexHome), path.resolve(autodevHome(process.env, paths.home))]);
    for (const home of homes) {
        check(
            `command catalogue ${checkout} in ${installedCommandCataloguePath(home)}`,
            installedCommandCatalogueDigest(home) === checkout,
            failures
        );
    }
}

export function checkMcodeProfile(paths: RunInstallPaths, failures: { value: number }): void {
    const autodevProviderHome = autodevHome(process.env, paths.home);
    const profileDirectory = mcodeManagedProfileDirectory(autodevProviderHome);
    try {
        const { managed, modelApi, operator } = reconcileMcodeProfiles({
            repositoryRoot: paths.repositoryRoot,
            autodevHome: autodevProviderHome,
            home: paths.home,
            check: true
        });
        const drifted = [...managed.drifted, ...modelApi.drifted, ...operator.drifted];
        if (drifted.length > 0) {
            writeLine(`missing-or-drifted MiniMax Code profile: ${drifted.join(", ")}`);
            failures.value = 1;
            return;
        }
        writeLine(`ok MiniMax Code profile (${profileDirectory}) generated from ${paths.repositoryRoot}/.rulesync`);
        writeLine(`ok MiniMax Code model-API profile (${modelApi.profileDirectory}) generated from ${paths.repositoryRoot}/config/providers.jsonc`);
        // The managed profile owns its own OAuth credential; until it is
        // signed in, every mcode ACP session/new is refused as sign-in
        // required and the Router routes around the provider.
        if (isMcodeManagedRegionSignedIn(profileDirectory)) writeLine(`ok MiniMax Code profile signed in (${MCODE_MANAGED_REGION.login})`);
        else {
            writeLine(
                `unavailable-provider mcode is not signed in (${MCODE_MANAGED_REGION.login}); run: MINIMAX_DATA_DIR=${profileDirectory} mcode login --region ${MCODE_MANAGED_REGION.login}`
            );
        }
        if (operator.profileDirectory === null) {
            writeLine("ok MiniMax Code operator profile absent; nothing to enroll");
        } else if (operator.conflicts.length > 0) {
            for (const conflict of operator.conflicts) writeLine(`conflict MiniMax Code operator profile: ${conflict}`);
        } else {
            writeLine(`ok MiniMax Code operator profile (${operator.profileDirectory}) enrolled from ${paths.repositoryRoot}/.rulesync`);
        }
    } catch (error) {
        writeLine(`missing-or-drifted MiniMax Code profile: ${errorMessage(error)}`);
        failures.value = 1;
    }
}

export function checkManagedToolchain(paths: RunInstallPaths, failures: { value: number }): void {
    const report = preflightManagedToolchain(paths.repositoryRoot, { ...process.env, HOME: paths.home, CODEX_HOME: paths.codexHome }, "observe");
    for (const problem of report.problems) writeLine(`missing-or-drifted managed toolchain: ${problem}`);
    if (report.problems.length > 0) failures.value = 1;
    else writeLine(`ok managed toolchain (Node ${report.node.version}, pnpm ${report.pnpm.version ?? "unknown"} at ${report.binDirectory})`);
}

export async function checkDependencies(paths: RunInstallPaths, failures: { value: number }): Promise<void> {
    const options = resolveDependencyOptions(process.env);
    if (checkUv() !== 0) failures.value = 1;
    if (checkCocoIndex(options) !== 0) failures.value = 1;
    if ((await checkCodeGraphEngine()) !== 0) failures.value = 1;
    if (checkGitHubMcpServer(options) !== 0) failures.value = 1;
    if (checkPlaywrightChromium(options) !== 0) failures.value = 1;
    if (
        checkAntigravity(options, undefined, {
            ...process.env,
            HOME: paths.home
        }) !== 0
    )
        failures.value = 1;
}
