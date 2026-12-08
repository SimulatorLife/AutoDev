import {
    chmodSync,
    closeSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    rmSync,
    unlinkSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import {
    ensureConsumerConfigFile,
    ensureWorkspaceCatalogFile,
    loadEffectiveConsumerConfig,
    RuleSyncRepository,
    updateConsumerConfig,
    writableWorkspaceCatalogFilePath
} from "@simulatorlife/autodev-data";
import { atomicWriteSync, parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import {
    parseTomlFile,
    runBridgeMcpCatalogue,
    runCompose,
    runExecutionContract,
    serializeToml,
    type TomlTable
} from "@simulatorlife/autodev-runtime/config";
import { autodevHome as resolveAutodevHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { listBundledPlugins } from "@simulatorlife/autodev-runtime/shared/bundled-plugins";
import { CODEX_HOST_ARGUMENT } from "@simulatorlife/autodev-runtime/shared/codex-host-argument";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { findAgyBinary, findCopilotBinary, resolveCommandOnPath } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { migrateLegacyRoutingConfig, type ShippedProviderConnectivity } from "../shared/routing-migration.ts";
import { tryAcquireRuntimeDirectoryLease } from "../shared/runtime-directory-lease.ts";
import type { RuntimeSourceTree } from "../shared/runtime-source-release.ts";
import { compareStrings } from "../shared/sorting.ts";
import { runCommandSync } from "../shared/subprocess.ts";
import { updateAntigravityPermissions, updateAntigravitySkills } from "./antigravity-settings.ts";
import { claudeCodeHeadersHelperCommand, reconcileClaudeCodeTelemetry } from "./claude-code-telemetry.ts";
import { createCodexMcpSource } from "./codex-mcp-source.ts";
import { createCodexPermissionsSource } from "./codex-permissions-source.ts";
import { applyCommandCatalogueApproval, pendingCommandCatalogueMessage } from "./command-catalogue-approval.ts";
import { codexHookTrustEntries, type CodexHookTrustEntry } from "./hook-trust.ts";
import { type LaunchAgentPaths, renderLaunchAgent, resolveLaunchAgentValues } from "./macos/launchagent.ts";
import { LaunchdClient } from "./macos/launchd.ts";
import { reconcileMcodeProfiles } from "./mcode-profile.ts";
import {
    collectRuntimeDependencyClosures,
    materializeRuntimeDependencyClosure,
    referencedRuntimeDependencyClosure,
    runtimeDependencyClosure
} from "./runtime-dependency-closure.ts";
import {
    computeRepositoryPathsFingerprint as computeRepositoryPathsFingerprint,
    doesSkillLinkMatch,
    linkRuntimeSource,
    linkSkillSource,
    materializeRuntimeContent,
    materializeRuntimeFile,
    readRepositoryInstallCache as readRepositoryInstallCache,
    readRulesyncPackageVersion,
    runRulesyncGenerate,
    runRulesyncGitignore,
    runRulesyncInstallFrozen,
    runtimeTarget,
    writeRepositoryInstallCache as writeRepositoryInstallCache
} from "./runtime-files.ts";
import { readRuntimePackageManifest, renderRuntimeMirrorPackage } from "./runtime-mirror-package.ts";
import { runtimeManifestGaps } from "./runtime-module-closure.ts";
import { removeStalePaths } from "./runtime-reconciliation.ts";
import { materializeRuntimeSourceGeneration } from "./runtime-source-generation.ts";
import { renderUserInstructions, userInstructionTarget } from "./user-instructions.ts";
import { userLevelSkills } from "./user-level-skills.ts";

const OBSOLETE_RUNTIME_PATH_REASON = "obsolete-runtime-path";

export const RUNTIME_MODULES = [
    "runtime/src/router/quota-poll.ts",
    "runtime/src/router/telemetry.ts",
    "runtime/src/router/git-commit-observation.ts",
    "runtime/src/telemetry/git-change-metrics.ts",
    "runtime/src/telemetry/otel-resource-context.ts",
    "runtime/src/telemetry/resource-context/index.ts",
    "runtime/src/telemetry/workspace-commit-observer.ts",
    "runtime/src/control-api/json-request-body.ts",
    "runtime/src/control-api/diagnostics.ts",
    "runtime/src/router/recovery-diagnostics.ts",
    "runtime/src/router/xacpx-journal.ts",
    "runtime/src/router/xacpx-discovery.ts",
    "runtime/src/router/routing.ts",
    "runtime/src/router/routing-state.ts",
    "runtime/src/control-api/playtesting.ts",
    "runtime/src/control-api/workspace-playtesting.ts",
    "runtime/src/control-api/workspace-visual-playtesting.ts",
    "runtime/src/control-api/playtesting-human-studies.ts",
    "runtime/src/control-api/playtesting-run-control.ts",
    "runtime/src/playtesting/launch-request-schema.ts",
    "runtime/src/playtesting/artifact-store.ts",
    "runtime/src/playtesting/adapter-client.ts",
    "runtime/src/playtesting/approved-config.ts",
    "runtime/src/playtesting/cohort-standardization-run.ts",
    "runtime/src/playtesting/docker-sandbox.ts",
    "runtime/src/playtesting/episode-runner.ts",
    "runtime/src/playtesting/hash-chain.ts",
    "runtime/src/playtesting/highlight-gif.ts",
    "runtime/src/playtesting/jsonl-framer.ts",
    "runtime/src/playtesting/loop-guard.ts",
    "runtime/src/playtesting/mcp.ts",
    "runtime/src/playtesting/run-control.ts",
    "runtime/src/playtesting/discovery-review.ts",
    "runtime/src/playtesting/analyst-process.ts",
    "runtime/src/playtesting/mcp-main.ts",
    "runtime/src/playtesting/stdio.ts",
    "runtime/src/playtesting/control-api-run-control-client.ts",
    "runtime/src/playtesting/packet-artifact-reconciliation.ts",
    "runtime/src/playtesting/policy-validity-run.ts",
    "runtime/src/playtesting/policies.ts",
    "runtime/src/playtesting/policy-workspace.ts",
    "runtime/src/playtesting/run-control-service.ts",
    "runtime/src/playtesting/smart-direct-policy.ts",
    "runtime/src/playtesting/codex-decision.ts",
    "runtime/src/playtesting/onejev-local-policy.ts",
    "runtime/src/playtesting/visual-browser-driver.ts",
    "runtime/src/playtesting/visual-browser-page.ts",
    "runtime/src/playtesting/visual-candidates.ts",
    "runtime/src/playtesting/control-character-sanitization.ts",
    "runtime/src/playtesting/visible-observation.ts",
    "runtime/src/playtesting/statistics/analysis.ts",
    "runtime/src/playtesting/statistics/environment.ts",
    "runtime/src/playtesting/statistics/index.ts",
    "runtime/src/playtesting/statistics/lock-manifest.ts",
    "runtime/src/playtesting/statistics/PYTHON_README.md",
    "runtime/src/playtesting/statistics/pyproject.toml",
    "runtime/src/playtesting/statistics/uv.lock",
    "runtime/src/playtesting/statistics/python_script/__main__.py",
    "runtime/src/playtesting/statistics/python_script/analysis.py",
    "runtime/src/playtesting/statistics/python_script/library_versions.py",
    "runtime/src/shared/map-concurrent-ordered.ts",
    "runtime/src/shared/bounded-wait.ts",
    "runtime/src/shared/serial-queue.ts",
    "runtime/src/shared/bundled-plugins.ts",
    "runtime/src/shared/codex-login.ts",
    "runtime/src/shared/provider-model-ids.ts",
    "runtime/src/shared/output.ts",
    "runtime/src/shared/subprocess.ts",
    "runtime/src/shared/cli-version.ts",
    "runtime/src/shared/error-message.ts",
    "runtime/src/shared/executable-path.ts",
    "runtime/src/shared/executables.ts",
    "runtime/src/shared/managed-toolchain.ts",
    "runtime/src/shared/short-temporary-directory.ts",
    "runtime/src/shared/acp-executors.ts",
    "runtime/src/shared/code-graph-workspace.ts",
    "runtime/src/shared/runtime-secrets.ts",
    "runtime/src/shared/private-service-files.ts",
    "runtime/src/shared/local-admission.ts",
    "runtime/src/shared/signed-token.ts",
    "runtime/src/shared/execution-context.ts",
    "runtime/src/shared/runtime-source-root.ts",
    "runtime/src/shared/installed-skills.ts",
    "runtime/src/shared/mcp-headers.ts",
    "runtime/src/shared/autodev-home.ts",
    "runtime/src/shared/env.ts",
    "runtime/src/shared/execution-contract.ts",
    "runtime/src/shared/git-commit-identity.ts",
    "runtime/src/shared/provider-http.ts",
    "runtime/src/shared/provider-limits.ts",
    "runtime/src/shared/provider-reset-headers.ts",
    "runtime/src/shared/entry-point.ts",
    "runtime/src/shared/request-content.ts",
    "runtime/src/shared/resolve-workspace.ts",
    "runtime/src/shared/tool-names.ts",
    "runtime/src/shared/shell-tokenize.ts",
    "runtime/src/shared/skill-reads.ts",
    "runtime/src/shared/service-lifecycle.ts",
    "runtime/src/shared/runtime-source-release.ts",
    "runtime/src/shared/runtime-directory-lease.ts",
    "runtime/src/shared/routing-migration.ts",
    "runtime/src/shared/routing-migration-extract.ts",
    "runtime/src/shared/router-ingress-client.ts",
    "runtime/src/shared/router-ingress-secret.ts",
    "runtime/src/shared/router-shutdown-budget.ts",
    "runtime/src/shared/unix-socket-ownership.ts",
    "runtime/src/shared/xacpx-peer-listing.ts",
    "runtime/src/shared/xacpx-discovery.ts",
    "runtime/src/shared/xacpx-coordinator-session.ts",
    "runtime/src/shared/xacpx-recovery-contract.ts",
    "runtime/src/shared/xacpx-socket-path.ts",
    "runtime/src/shared/sorting.ts",
    "runtime/src/shared/core-contract.ts",
    "runtime/src/shared/codex-host-argument.ts",
    "runtime/vendor/jev-playtest-lab/src/core.js",
    "runtime/src/control-api/request-handler.ts",
    "runtime/src/control-api/github.ts",
    "runtime/src/router/metric-label.ts",
    "runtime/src/router/usage.ts",
    "runtime/src/router/control-plane-config.ts",
    "runtime/src/router/proxy.ts",
    "runtime/src/router/http.ts",
    "runtime/src/router/server.ts",
    "runtime/src/router/ingress.ts",
    "runtime/src/router/session-affinity-history.ts",
    "runtime/src/router/ingress-control.ts",
    "runtime/src/router/ingress-main.ts",
    "runtime/src/router/shared-state-ipc.ts",
    "runtime/src/router/xacpx-ipc-proxy.ts",
    "runtime/src/router/auth.ts",
    "runtime/src/router/concurrency/index.ts",
    "runtime/src/router/cooldown/index.ts",
    "runtime/src/router/events.ts",
    "runtime/src/router/lifecycle/index.ts",
    "runtime/src/router/playtesting-shutdown.ts",
    "runtime/src/router/live-feed.ts",
    "runtime/src/router/persistence/index.ts",
    "runtime/src/router/status.ts",
    "runtime/src/router/client-surface.ts",
    "runtime/src/agents/index.ts",
    "runtime/src/agents/agent-activity.ts",
    "runtime/src/agents/agent-activity-instance.ts",
    "runtime/src/agents/orchestrator-policy.ts",
    "runtime/src/agents/read-only-policy.ts",
    "runtime/src/config/index.ts",
    "runtime/src/config/cli-args.ts",
    "runtime/src/config/compose-user-config.ts",
    "runtime/src/config/config-files.ts",
    "runtime/src/config/render-bridge-mcp-catalogue.ts",
    "runtime/src/config/render-chatgpt-supergateway.ts",
    "runtime/src/config/render-execution-contract.ts",
    "runtime/src/telemetry/index.ts",
    "runtime/src/telemetry/github-metrics.ts",
    "runtime/src/telemetry/provider-phases.ts",
    "runtime/src/telemetry/tracer-provider.ts",
    "runtime/src/telemetry/otlp-config.ts",
    "runtime/src/telemetry/otel-headers-helper.ts",
    "runtime/src/providers/codex-auth.ts",
    "runtime/src/providers/model-discovery.ts",
    "runtime/src/providers/cli-versions.ts",
    "runtime/src/providers/claude-credential.ts",
    "runtime/src/providers/opencli.ts",
    "runtime/src/providers/opencli-browser.ts",
    "runtime/src/providers/opencli-executions.ts",
    "runtime/src/shared/opencli-mcp-app.ts",
    "runtime/src/providers/opencli-turn.ts",
    "runtime/src/providers/opencli-role.ts",
    "runtime/src/mcp/command-invocation.ts",
    "runtime/src/mcp/commands-catalogue.ts",
    "runtime/src/mcp/command-process-tree.ts",
    "runtime/src/mcp/command-recovery-record.ts",
    "runtime/src/mcp/command-supervisor.ts",
    "runtime/src/mcp/command-input-revision.ts",
    "runtime/src/mcp/command-scheduler.ts",
    "runtime/src/mcp/command-task-store.ts",
    "runtime/src/mcp/commands-execution.ts",
    "runtime/src/mcp/commands-registry-proxy.ts",
    "runtime/src/mcp/commands-server.ts",
    "runtime/src/mcp/commands-main.ts",
    "runtime/src/mcp/remote-transport.ts",
    "runtime/src/mcp/filesystem-server.ts",
    "runtime/src/mcp/mcp-telemetry.ts",
    "runtime/src/mcp/launcher.ts",
    "runtime/src/mcp/chatgpt-backend-pool.ts",
    "runtime/src/mcp/cocoindex-daemon.ts",
    "runtime/src/mcp/chatgpt-supergateway-probe.ts",
    "runtime/src/mcp/tool-discovery.ts",
    "runtime/src/mcp/gateway-admission.ts",
    "runtime/src/mcp/external-project-policy.ts",
    "runtime/src/mcp/external-workspace-admission.ts",
    "runtime/src/mcp/external-workspace-state.ts",
    "runtime/src/mcp/workspace-control.ts",
    "runtime/src/mcp/chatgpt-goals.ts",
    "runtime/src/mcp/chatgpt-goal-operator.ts",
    "runtime/src/mcp/chatgpt-browser-turns.ts",
    "runtime/src/mcp/chatgpt-browser-enrollments.ts",
    "runtime/src/mcp/chatgpt-conversation-aliases.ts",
    "runtime/src/mcp/chatgpt-browser-continuation.ts",
    "runtime/src/mcp/chatgpt-goal-ui.ts",
    "runtime/src/mcp/gateway-observations.ts",
    "runtime/src/mcp/gateway-client.ts",
    "runtime/src/mcp/session-grant.ts",
    "runtime/src/mcp/chatgpt-filesystem-sandbox.ts",
    "runtime/src/shared/role-subagents.ts",
    "runtime/src/cli/diagnostics.ts",
    "runtime/src/cli/command-choice.ts",
    "runtime/src/cli/config.ts",
    "runtime/src/cli/workspaces.ts",
    "runtime/src/cli/router-status.ts",
    "runtime/src/cli/router-status-client.ts",
    "runtime/src/cli/provider-agent.ts",
    "runtime/src/cli/mcp-gateway-service.ts",
    "runtime/src/hooks/hook-log.ts",
    "runtime/src/hooks/hook-payload.ts",
    "runtime/src/hooks/hook-roots.ts",
    "runtime/src/hooks/skill-read-telemetry.ts",
    "runtime/src/hooks/session-start.ts",
    "runtime/src/hooks/native-session.ts",
    "runtime/src/shared/runtime-observation.ts",
    "runtime/src/shared/native-session-observation.ts",
    "runtime/src/mcp/chatgpt-session-observation.ts",
    "runtime/src/shared/skill-read-observation.ts",
    "runtime/src/platform/macos/launchd.ts",
    "runtime/src/platform/index.ts",
    "runtime/src/platform/host-arch.ts",
    "runtime/src/config/node-runtime.ts",
    "runtime/src/platform/macos/launchagent.ts",
    "runtime/src/platform/router-ensure.ts",
    "runtime/src/platform/opencli-ensure.ts",
    "runtime/src/platform/opencli-browser-install.ts",
    "runtime/src/platform/code-graph-ensure.ts",
    "runtime/src/platform/antigravity-settings.ts",
    "runtime/src/platform/claude-code-telemetry.ts",
    "runtime/src/platform/runtime-files.ts",
    "runtime/src/platform/runtime-mirror-package.ts",
    "runtime/src/platform/runtime-reconciliation.ts",
    "runtime/src/platform/runtime-source-generation.ts",
    "runtime/src/platform/runtime-dependency-closure.ts",
    "runtime/src/platform/runtime-module-closure.ts",
    "runtime/src/platform/command-catalogue-approval.ts",
    "runtime/src/platform/user-level-skills.ts",
    "runtime/src/platform/service-restart.ts",
    "runtime/src/platform/usage-stack.ts",
    "runtime/src/platform/verify-deployed-usage.ts",
    "runtime/src/platform/sleep.ts",
    "runtime/src/platform/install-state.ts",
    "runtime/src/platform/dependencies.ts",
    "runtime/src/platform/health-probe.ts",
    "runtime/src/platform/console-build.ts",
    "runtime/src/platform/console-ensure.ts",
    "runtime/src/platform/install-materializer.ts",
    "runtime/src/platform/mcp-gateway-task-listing.ts",
    "runtime/src/platform/install-command.ts",
    "runtime/src/platform/chatgpt-tunnel-install.ts",
    "runtime/src/platform/mcp-gateway-policy-review.ts",
    "runtime/src/platform/mcp-gateway-replacement.ts",
    "runtime/src/platform/mcp-gateway-service.ts",
    "runtime/src/platform/install-check.ts",
    "runtime/src/platform/toolchain-preflight.ts",
    "runtime/src/platform/codex-mcp-source.ts",
    "runtime/src/platform/codex-permissions-source.ts",
    "runtime/src/platform/hook-trust.ts",
    "runtime/src/hooks/block-ccc-cli.ts",
    "runtime/src/hooks/role-sandbox.ts",
    "runtime/src/hooks/file-surface.ts",
    "runtime/src/acp/mcode-model-value.ts",
    "runtime/src/acp/provider-profiles.ts",
    "runtime/src/xacpx/coordinator-journal.ts",
    "runtime/src/xacpx/compaction.ts",
    "runtime/src/xacpx/discovery-probe.ts",
    "runtime/src/xacpx/executor-supervisor.ts",
    "runtime/src/xacpx/http.ts",
    "runtime/src/xacpx/manager.ts",
    "runtime/src/xacpx/mcp-launch-environment.ts",
    "runtime/src/xacpx/orchestration-contracts.ts",
    "runtime/src/xacpx/orchestration-ipc.ts",
    "runtime/src/xacpx/peer-delegation.ts",
    "runtime/src/xacpx/pin-ledger.ts",
    "runtime/src/platform/mcode-profile.ts",
    "runtime/src/platform/user-instructions.ts"
] as const;
export const OBSOLETE_RUNTIME_DATA_FILES = [
    path.join("run", "claude-rate-limit.json"),
    // Model catalogues the Router served to Codex's retired local provider.
    ...[
        "codex",
        "claude",
        "minimax",
        "antigravity-gemini",
        "antigravity-argon",
        "antigravity-claude-gpt",
        "opencli",
        "opencli-chatgpt",
        "opencli-gemini"
    ].map((name) => `${name}-model-catalog.json`)
] as const;
export const OBSOLETE_CLAUDE_SKILL_VIEWS = path.join("provider-runtime", "claude");
export const HOOKS = [
    "ensure-autodev-console.sh",
    "ensure-autodev-opencli-proxy.sh",
    "ensure-autodev-model-router.sh",
    "run-autodev-opencli-proxy.sh",
    "run-autodev-model-router.sh",
    "run-autodev-console.sh",
    "run-autodev-hook.sh"
] as const;
export const MCP_LAUNCHERS = ["run-autodev-mcp.sh"] as const;
export const PROFILES = [] as const;
/**
The Codex role files and composed prompt fragments the installer used to
materialize. Roles are now read from the RuleSync subagents the Runtime source
tree carries, so these have no reader.
*/
const OBSOLETE_ROLE_FILES = [
    "browser-tester",
    "default",
    "docs-researcher",
    "explorer",
    "github-worker",
    "playtest-analyst",
    "playtester",
    "smart",
    "validator",
    "worker"
].map((role) => path.join("agents", `${role}.toml`));
/**
Codex custom prompts (slash commands) are materialized at
`$CODEX_HOME/prompts/<name>.md` from the canonical `.rulesync/commands/`
source. Data owns parsing and validation; Runtime selects the `codexcli`
target and manages its generated projection.
*/
export const LEGACY_SKILL_DIRS = ["skills", "agents/skills"] as const;
export const RULES = ["rulesync.rules"] as const;
export const LAUNCH_LABELS = ["com.codex.autodev-console", "com.codex.model-router", "com.codex.opencli-proxy"] as const;
export const OBSOLETE_LAUNCH = [
    "com.codex.antigravity-litellm",
    "com.codex.otel-collector",
    "com.codex.claude-bridge",
    "com.codex.minimax-proxy",
    "com.codex.antigravity-proxy",
    "com.codex.copilot-proxy"
] as const;
const OBSOLETE_COLLECTOR_HOOKS = [
    "otel/ensure-autodev-otel-collector.sh",
    "otel/provision-autodev-otel-collector.sh",
    "otel/run-autodev-otel-collector.sh"
] as const;
export const OBSOLETE_PATHS = [
    ".config/litellm/antigravity.yaml",
    ".codex/codex-antigravity-litellm-config.sha256",
    ".codex/antigravity.config.toml",
    ".codex/antigravity-model-catalog.json",
    ".codex/claude.config.toml",
    ".codex/minimax.config.toml",
    ".codex/antigravity-gemini.config.toml",
    ".codex/antigravity-argon.config.toml",
    ".codex/antigravity-claude-gpt.config.toml"
] as const;
export const OBSOLETE_DASHBOARD = "codex-model-router-dashboard.html";
export const OBSOLETE_HOOKS = [
    "codex-model-router.mjs",
    "log-subagent-model.sh",
    "run-codex-antigravity-litellm.sh",
    "codex-minimax-responses-proxy.mjs",
    "codex-copilot-cli-responses-proxy.mjs",
    "codex-antigravity-cli-responses-proxy.mjs",
    "codex-model-router-status.mjs",
    "codex-claude-cli-responses-proxy.py",
    "ensure-codex-antigravity-proxy.sh",
    "ensure-codex-claude-bridge.sh",
    "ensure-codex-console.sh",
    "ensure-codex-copilot-proxy.sh",
    "ensure-codex-minimax-proxy.sh",
    "ensure-codex-model-router.sh",
    "ensure-codex-opencli-proxy.sh",
    "enforce-root-delegation.sh",
    "run-codex-antigravity-proxy.sh",
    "run-codex-claude-bridge.sh",
    "run-codex-console.sh",
    "run-codex-copilot-cli-responses-proxy.sh",
    "run-codex-model-router.sh",
    "run-codex-opencli-proxy.sh"
] as const;
export const OBSOLETE_DIRS = ["scripts", "codex", "codex/skills"] as const;
/**
The trust hashes Codex expects for the canonical hooks.

Codex hashes each hook it is asked to run and refuses to run one whose hash
is not trusted, so the installer has to write the hash Codex computes for
the hook definition it is given. The key is the hook's position in the
projected `hooks.json` -- `<event>:<group>:<hook>` -- and the value is that
hash.

The hash belongs to the definition, not to a table, so it is computed from
the installed hooks file rather than kept here: a table of hashes drifts
from the declaration the moment the declaration changes, and Codex skips a
drifted or unlisted hook without saying so.
*/
const CONFIG_TOML_KEY_PREFIX = "config.toml:";
const HOOKS_JSON = "hooks.json";
const OBSOLETE_RUNTIME_DIRECTORY = "obsolete-runtime-directory";
const CONFIG_TOML_FILE = "config.toml";

/**
The trust entries for the hooks Codex is given at user level.
*/
function codexUserHookTrustEntries(codexHome: string): CodexHookTrustEntry[] {
    const hooksPath = path.join(codexHome, HOOKS_JSON);
    if (!doesFileExist(hooksPath)) return [];
    return codexHookTrustEntries(JSON.parse(readFileSync(hooksPath, "utf8")));
}

export function syncHookTrust(configPath: string, codexHome: string, repositoryRoot: string): void {
    if (!doesFileExist(configPath)) return;
    const config = parseTomlFile(configPath, "config", false);
    const hooksTable = config.hooks && typeof config.hooks === "object" && !Array.isArray(config.hooks) ? (config.hooks as TomlTable) : {};
    const stateTable =
        hooksTable.state && typeof hooksTable.state === "object" && !Array.isArray(hooksTable.state) ? (hooksTable.state as TomlTable) : {};

    for (const key of Object.keys(stateTable)) {
        if (key.includes(CONFIG_TOML_KEY_PREFIX)) delete stateTable[key];
    }

    const userHooksJson = path.join(codexHome, HOOKS_JSON);
    const projectHooksJson = path.join(repositoryRoot, ".codex", HOOKS_JSON);
    const entries = codexUserHookTrustEntries(codexHome);

    for (const key of Object.keys(stateTable)) {
        if (key.startsWith(`${projectHooksJson}:`)) delete stateTable[key];
        // A position the installed hooks file no longer has is a hook that is
        // gone; its trust entry is stale state about a hook Codex will not run.
        if (key.startsWith(`${userHooksJson}:`) && entries.every((entry) => key !== `${userHooksJson}:${entry.key}`)) delete stateTable[key];
    }
    for (const entry of entries) stateTable[`${userHooksJson}:${entry.key}`] = { trusted_hash: entry.hash };

    hooksTable.state = stateTable;
    config.hooks = hooksTable;
    atomicWriteSync(configPath, serializeToml(config), {
        mode: 0o644,
        skipUnchanged: true
    });
}

export function isHookTrustValid(configPath: string, codexHome: string, repositoryRoot: string): boolean {
    if (!doesFileExist(configPath)) return false;
    try {
        const config = parseTomlFile(configPath, "config", false);
        const hooksTable = config.hooks && typeof config.hooks === "object" && !Array.isArray(config.hooks) ? (config.hooks as TomlTable) : null;
        if (!hooksTable) return false;
        const stateTable =
            hooksTable.state && typeof hooksTable.state === "object" && !Array.isArray(hooksTable.state) ? (hooksTable.state as TomlTable) : null;
        if (!stateTable) return false;

        for (const key of Object.keys(stateTable)) {
            if (key.includes(CONFIG_TOML_KEY_PREFIX)) return false;
        }

        const userHooksJson = path.join(codexHome, HOOKS_JSON);
        const projectHooksJson = path.join(repositoryRoot, ".codex", HOOKS_JSON);
        const entries = codexUserHookTrustEntries(codexHome);
        if (entries.length === 0) return false;

        for (const entry of entries) {
            const userEntry = stateTable[`${userHooksJson}:${entry.key}`] as { trusted_hash?: string } | undefined;
            if (userEntry?.trusted_hash !== entry.hash) return false;
        }
        return Object.keys(stateTable).every((key) => !key.startsWith(`${projectHooksJson}:`));
    } catch {
        return false;
    }
}

interface MaterializeOptions {
    repositoryRoot: string;
    home: string;
    codexHome: string;
    autodevHome?: string;
    materializeOnly: boolean;
    codexMcpSource: string;
    /**
  The command catalogue digest the operator approved on the installer's
  command line, never from the environment (which loads the checkout's
  `.env`).
  */
    approvedCommandCatalogue?: string | undefined;
}

function isCommandAvailable(command: string): boolean {
    return resolveCommandOnPath(command) !== null;
}

/**
Installed native CLI harnesses whose global MCP configuration RuleSync can
project today. Both materialization and read-only drift checks consume this
discovery function. App-only enrollment must qualify the native harness and
its configuration scope before adding a target.
*/
export function installedGlobalMcpTargets(
    isInstalled: (command: string) => boolean = (command) =>
        command === "copilot" ? findCopilotBinary() !== null : command === "agy" ? findAgyBinary() !== null : isCommandAvailable(command)
): string[] {
    return (
        [
            ["claude", "claudecode"],
            ["copilot", "copilotcli"],
            ["agy", "antigravity-cli"]
        ] as const
    )
        .filter(([command]) => isInstalled(command))
        .map(([, target]) => target);
}

/**
Regenerate and verify the canonical RuleSync skill projections. A successful
generation alone is not enough to report convergence: the pinned CLI's
`--check` must also confirm that every configured target matches the
canonical `.rulesync/skills` source.
*/
export function materializeRuleSyncSkillProjections(repositoryRoot: string): void {
    generateRepositoryRulesync(repositoryRoot);
    generateRepositoryRulesync(repositoryRoot, { check: true });
}

const PER_REPO_MODE_PATTERN = /mode:\s*per_repo/u;
const LINE_SPLIT_PATTERN = /\r?\n/u;
const MD_EXTENSION_PATTERN = /\.md$/u;
const IGNORE_DIRS_LINE_PATTERN = /^\s*IGNORE_DIRS\s*=/iu;

function extractIgnoreDirectories(line: string): string[] {
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) return [];
    let value = line.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
    }
    return value ? value.split(",") : [];
}

const REPOMIX_CONFIG_CANDIDATES = [
    "repomix.config.json",
    "repomix.config.jsonc",
    "repomix.config.json5",
    "repomix.config.ts",
    "repomix.config.js",
    "repomix.config.mjs",
    "repomix.config.cjs"
] as const;

function doesRepositoryNeedBootstrapExclusionsRun(options: MaterializeOptions): boolean {
    if (process.env.CGC_MODE === "per_repo") {
        return true;
    }
    for (const relative of [".codegraphcontext", ".cgcignore", ".repomixignore", ...REPOMIX_CONFIG_CANDIDATES]) {
        if (doesFileExist(path.join(options.repositoryRoot, relative))) {
            return true;
        }
    }
    const cgcConfigPath = path.join(options.home, ".codegraphcontext", "config.yaml");
    if (doesFileExist(cgcConfigPath)) {
        try {
            const content = readFileSync(cgcConfigPath, "utf8");
            if (PER_REPO_MODE_PATTERN.test(content) || content.includes(options.repositoryRoot)) {
                return true;
            }
        } catch {
            return true;
        }
    }
    return false;
}

function ensureBootstrapScript(options: MaterializeOptions): void {
    const binDirectory = path.join(options.home, ".local", "bin");
    mkdirSync(binDirectory, { recursive: true });
    const target = path.join(binDirectory, "autodev-bootstrap");
    const scriptPath = path.join(options.repositoryRoot, "scripts", "bootstrap-repo-exclusions.sh");
    chmodSync(scriptPath, 0o755);
    linkRuntimeSource(scriptPath, target);
    if (!doesRepositoryNeedBootstrapExclusionsRun(options)) {
        return;
    }
    // Non-fatal: a bootstrap that fails during install is not reported.
    runCommandSync(target, [options.repositoryRoot], { stdio: "ignore" });
}

const CGC_IGNORE_FILE = ".cgcignore";

export const UNIVERSAL_GIT_EXCLUDES = [
    ".codegraphcontext/",
    ".cgc/",
    ".cgc_cache/",
    ".cgc-cache/",
    ".cgc-state/",
    ".cgc-state-*/",
    CGC_IGNORE_FILE,
    ".repograph/",
    ".repomix/",
    "repomix-output.*",
    "repomix-output-*/",
    ".repomix-output.*",
    ".repomixignore",
    "CGC_REPORT.md",
    "CGC_REPORT*.md",
    "cgc_report.md",
    "cgc_report*.md",
    ".cocoindex_code/",
    ".lsp/",
    ".lsp-cache/",
    ".ccls-cache/",
    ".clangd/",
    ".agent-cache/",
    ".agents/cache/",
    ".claude/cache/",
    ".playwright-mcp/",
    ".playwright/",
    "mcp_debug.log",
    "*.launchd.*.log",
    "*.tsbuildinfo",
    ".nyc_output/"
] as const;

export const CGC_IGNORE_DIRS =
    "node_modules,dist,build,target,out,coverage,.venv,venv,env,.git,.idea,.vscode,.codegraphcontext,.cgc,.cgc_cache,.cgc-cache,.cgc-state,.repograph,.repomix,.cocoindex_code,.lsp,.lsp-cache,.ccls-cache,.clangd,.agent-cache,.playwright-mcp,.playwright,.ruff_cache,.tox,.nox,.turbo,.svelte-kit,.cache,.tmp,.nyc_output";

export const CGC_GLOBAL_PATTERNS = [
    ".codegraphcontext/",
    ".cgc/",
    ".cgc_cache/",
    ".cgc-cache/",
    ".cgc-state/",
    ".cgc-state-*/",
    CGC_IGNORE_FILE,
    ".repograph/",
    "repomix-output.*",
    ".repomix-output.*",
    "repomix-output-*/",
    ".repomix/",
    ".repomixignore",
    "CGC_REPORT.md",
    "CGC_REPORT*.md",
    "cgc_report.md",
    "cgc_report*.md",
    ".cocoindex_code/",
    ".lsp/",
    ".lsp-cache/",
    ".ccls-cache/",
    ".clangd/",
    ".agent-cache/",
    ".agents/cache/",
    ".claude/cache/",
    ".playwright-mcp/",
    ".playwright/",
    "mcp_debug.log",
    "*.launchd.*.log",
    "*.tsbuildinfo",
    ".nyc_output/",
    ".ruff_cache/",
    ".tox/",
    ".nox/",
    ".turbo/",
    ".svelte-kit/",
    ".cache/",
    ".tmp/",
    ".coverage"
] as const;

export const REPOMIX_CUSTOM_PATTERNS = [
    "**/.codegraphcontext/**",
    "**/.cgc/**",
    "**/.cgc_cache/**",
    "**/.cgc-cache/**",
    "**/.cgc-state/**",
    "**/.cgc-state-*/**",
    "**/.cgcignore",
    "**/.repomix/**",
    "**/repomix-output.*",
    "**/.repomix-output.*",
    "**/repomix-output-*/**",
    "**/.repomixignore",
    "**/CGC_REPORT.md",
    "**/CGC_REPORT*.md",
    "**/cgc_report.md",
    "**/cgc_report*.md",
    "**/.cocoindex_code/**",
    "**/.lsp/**",
    "**/.lsp-cache/**",
    "**/.ccls-cache/**",
    "**/.clangd/**",
    "**/.agent-cache/**",
    "**/.agents/cache/**",
    "**/.claude/cache/**",
    "**/.playwright-mcp/**",
    "**/.playwright/**",
    "**/.ruff_cache/**",
    "**/.tox/**",
    "**/.nox/**",
    "**/.turbo/**",
    "**/.svelte-kit/**",
    "**/.cache/**",
    "**/.tmp/**",
    "**/*.tsbuildinfo",
    "**/.coverage",
    "**/.repograph/**",
    "**/.nyc_output/**"
] as const;

function getGlobalGitExcludesFile(): string {
    const result = runCommandSync("git", ["config", "--global", "--get", "core.excludesFile"], { stdio: ["ignore", "pipe", "ignore"] });
    return result.status === 0 ? result.stdout.trim() : "";
}

function ensureGlobalGitExcludes(options: MaterializeOptions): void {
    let excludesFile = getGlobalGitExcludesFile();
    if (!excludesFile) {
        excludesFile = path.join(options.home, ".gitignore_global");
        // Ignored if git config cannot be set.
        runCommandSync("git", ["config", "--global", "core.excludesFile", excludesFile], { stdio: "ignore" });
    } else if (excludesFile.startsWith("~")) {
        excludesFile = path.join(options.home, excludesFile.slice(1));
    }

    mkdirSync(path.dirname(excludesFile), { recursive: true });
    const existing = doesFileExist(excludesFile) ? readFileSync(excludesFile, "utf8") : "";
    const existingLines = new Set(existing.split(LINE_SPLIT_PATTERN));
    const missing = UNIVERSAL_GIT_EXCLUDES.filter((p) => !existingLines.has(p));
    if (missing.length > 0) {
        const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
        const header = "# AutoDev universal exclusions (CodeGraphContext, Repomix, and caches)\n";
        atomicWriteSync(excludesFile, `${existing}${prefix}${header}${missing.join("\n")}\n`);
    }
}

function ensureGlobalRepomixConfig(options: MaterializeOptions): void {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(options.home, ".config");
    const configDirectory = path.join(xdgConfig, "repomix");
    mkdirSync(configDirectory, { recursive: true });
    const configFile = path.join(configDirectory, "repomix.config.json");

    let existingRaw = "";
    let parsed: Record<string, unknown> = {};
    if (doesFileExist(configFile)) {
        try {
            existingRaw = readFileSync(configFile, "utf8");
            parsed = JSON.parse(existingRaw);
        } catch {
            parsed = {};
        }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) parsed = {};
    const ignore = (parsed.ignore && typeof parsed.ignore === "object" && !Array.isArray(parsed.ignore) ? parsed.ignore : {}) as Record<
        string,
        unknown
    >;
    ignore.useGitignore = true;
    ignore.useDefaultPatterns = true;
    ignore.useDotIgnore = true;

    const existingPatterns = new Set(Array.isArray(ignore.customPatterns) ? (ignore.customPatterns as string[]) : []);
    for (const pattern of REPOMIX_CUSTOM_PATTERNS) {
        existingPatterns.add(pattern);
    }
    ignore.customPatterns = Array.from(existingPatterns);
    parsed.ignore = ignore;
    const nextRaw = `${JSON.stringify(parsed, null, 2)}\n`;
    if (nextRaw !== existingRaw) {
        atomicWriteSync(configFile, nextRaw);
    }
}

const CGC_GLOBAL_HELPERS_PATCH = `

def find_global_cgcignore() -> Optional[Path]:
    """Check for global .cgcignore in ~/.codegraphcontext/.cgcignore."""
    global_path = Path.home() / ".codegraphcontext" / ".cgcignore"
    if global_path.exists():
        return global_path
    return None


def find_git_exclude(project_root: Path) -> Optional[Path]:
    """Find .git/info/exclude in the repository."""
    exclude_path = project_root / ".git" / "info" / "exclude"
    if exclude_path.exists():
        return exclude_path
    return None


def find_global_gitignore() -> Optional[Path]:
    """Find global gitignore configured in git core.excludesFile."""
    try:
        import subprocess
        result = subprocess.run(
            ["git", "config", "--global", "--get", "core.excludesFile"],
            capture_output=True,
            text=True,
            timeout=2,
        )
        if result.returncode == 0 and result.stdout.strip():
            p = Path(result.stdout.strip()).expanduser()
            if p.exists():
                return p
    except Exception:
        pass
    default_global = Path.home() / ".gitignore_global"
    if default_global.exists():
        return default_global
    return None
`;

function insertAfterDefaultIgnorePatterns(content: string, addition: string): string {
    const index = content.indexOf("DEFAULT_IGNORE_PATTERNS = [");
    if (index === -1) return content;
    const insertPos = content.indexOf("\n", index) + 1;
    return `${content.slice(0, insertPos)}${addition}${content.slice(insertPos)}`;
}

function patchCodeGraphContextConstants(codeGraphContextDirectory: string): void {
    const constantsFile = path.join(codeGraphContextDirectory, "tools", "indexing", "constants.py");
    if (!doesFileExist(constantsFile)) return;
    const original = readFileSync(constantsFile, "utf8");
    let content = original;
    if (!content.includes("repomix-output.*")) {
        content = insertAfterDefaultIgnorePatterns(
            content,
            '\n    # Repomix outputs\n    "repomix-output.*",\n    ".repomix-output.*",\n    "repomix-output-*/",\n    ".repomix/",\n'
        );
    }
    if (!content.includes("CGC_REPORT.md")) {
        content = insertAfterDefaultIgnorePatterns(
            content,
            '\n    # CGC Report artifacts\n    "CGC_REPORT.md",\n    "CGC_REPORT*.md",\n    "cgc_report.md",\n    "cgc_report*.md",\n'
        );
    }
    if (content !== original) atomicWriteSync(constantsFile, content);
}

function patchCodeGraphContextIgnore(codeGraphContextDirectory: string): void {
    const cgcignoreFile = path.join(codeGraphContextDirectory, "core", "cgcignore.py");
    if (!doesFileExist(cgcignoreFile)) return;
    const cgcCode = readFileSync(cgcignoreFile, "utf8");
    if (cgcCode.includes("find_global_cgcignore")) return;
    const buildPos = cgcCode.indexOf("def build_ignore_spec(");
    if (buildPos === -1) return;
    atomicWriteSync(cgcignoreFile, `${cgcCode.slice(0, buildPos)}${CGC_GLOBAL_HELPERS_PATCH}\n${cgcCode.slice(buildPos)}`);
}

export function patchCodeGraphContextFalkorDatabase(codeGraphContextDirectory: string): void {
    const databaseFalkorFile = path.join(codeGraphContextDirectory, "core", "database_falkordb.py");
    if (doesFileExist(databaseFalkorFile)) {
        const original = readFileSync(databaseFalkorFile, "utf8");
        const updated = original.replace("atexit.register(self.shutdown)", "atexit.register(self.close_driver)");
        if (updated !== original) atomicWriteSync(databaseFalkorFile, updated);
    }
    const workerFile = path.join(codeGraphContextDirectory, "core", "falkor_worker.py");
    if (doesFileExist(workerFile)) {
        const original = readFileSync(workerFile, "utf8");
        const upstreamTarget =
            '        except Exception as e:\n            logger.error(\n                f"Port {port} is already occupied by another service and cannot be reused by FalkorDB. "';
        const previousPatch = [
            "        except Exception as e:",
            "            try:",
            "                from redis import Redis",
            '                Redis(host="127.0.0.1", port=port, password=os.getenv("FALKORDB_PASSWORD") or None).shutdown(save=True)',
            "                time.sleep(0.3)",
            "            except Exception:",
            "                pass",
            '            if is_port_in_use("127.0.0.1", port):',
            "                logger.error(",
            '                    f"Port {port} is already occupied by another service and cannot be reused by FalkorDB. "'
        ].join("\n");
        const replacement = [
            "        except Exception as e:",
            "            from redis import Redis",
            '            for pw in dict.fromkeys((os.getenv("FALKORDB_PASSWORD") or None, None)):',
            "                try:",
            '                    Redis(host="127.0.0.1", port=port, password=pw).shutdown(save=True)',
            "                    time.sleep(0.3)",
            "                    break",
            "                except Exception:",
            "                    pass",
            '            if is_port_in_use("127.0.0.1", port):',
            "                logger.error(",
            '                    f"Port {port} is already occupied by another service and cannot be reused by FalkorDB. "'
        ].join("\n");
        if (original.includes(previousPatch)) {
            const updated = original.replace(previousPatch, replacement);
            if (updated !== original) atomicWriteSync(workerFile, updated);
        } else if (original.includes(upstreamTarget) && !original.includes("for pw in dict.fromkeys(")) {
            const updated = original
                .replace(upstreamTarget, replacement)
                .replace(
                    '                f"Underlying error: {e}"\n            )\n            sys.exit(1)',
                    '                    f"Underlying error: {e}"\n                )\n                sys.exit(1)'
                );
            if (updated !== original) atomicWriteSync(workerFile, updated);
        }
    }
    // FalkorDB Lite's range index loses lookups for integer 0 after an RDB
    // save/reload. Indexing `occurrence_index` (0 for every non-colliding
    // symbol) therefore breaks subsequent `MATCH (n:<Label> {...,
    // occurrence_index: row.occurrence_index})` linking passes, leaving files
    // with zero `(File)-[:CONTAINS]->(Function|Class|...)` and zero
    // `Parameter` edges. Keep `(name, path, line_number)` indexed and drop any
    // persisted `occurrence_index` range index on FalkorDB.
    const schemaFile = path.join(codeGraphContextDirectory, "tools", "indexing", "schema.py");
    if (doesFileExist(schemaFile)) {
        const original = readFileSync(schemaFile, "utf8");
        const upstreamSchemaTarget = [
            "                for _label, _var in POSITIONAL_IDENTITY_LABELS.items():",
            "                    ddl.run(",
            '                        f"CREATE INDEX IF NOT EXISTS FOR ({_var}:{_label}) "',
            '                        f"ON ({_var}.name, {_var}.path, {_var}.line_number, {_var}.occurrence_index)"',
            "                    )"
        ].join("\n");
        const schemaReplacement = [
            "                try:",
            "                    _falkor_indexed = {",
            '                        row.get("label"): set(row.get("properties") or [])',
            '                        for row in session.run("CALL db.indexes()").data()',
            "                    }",
            "                except Exception:",
            "                    _falkor_indexed = {}",
            "                for _label, _var in POSITIONAL_IDENTITY_LABELS.items():",
            '                    if "occurrence_index" in _falkor_indexed.get(_label, ()):',
            "                        ddl.run(",
            '                            f"DROP INDEX FOR ({_var}:{_label}) "',
            '                            f"ON ({_var}.occurrence_index)"',
            "                        )",
            "                    ddl.run(",
            '                        f"CREATE INDEX IF NOT EXISTS FOR ({_var}:{_label}) "',
            '                        f"ON ({_var}.name, {_var}.path, {_var}.line_number)"',
            "                    )"
        ].join("\n");
        if (original.includes(upstreamSchemaTarget) && !original.includes("DROP INDEX FOR ({_var}:{_label})")) {
            const updated = original.replace(upstreamSchemaTarget, schemaReplacement);
            if (updated !== original) atomicWriteSync(schemaFile, updated);
        }
    }
}

function ensureCodeGraphContextPackagePatches(home: string): void {
    const libraryDirectory = path.join(home, ".local", "pipx", "venvs", "codegraphcontext", "lib");
    if (!doesFileExist(libraryDirectory)) return;
    let entries: string[];
    try {
        entries = readdirSync(libraryDirectory);
    } catch {
        return;
    }
    for (const entry of entries) {
        if (!entry.startsWith("python")) continue;
        const codeGraphContextDirectory = path.join(libraryDirectory, entry, "site-packages", "codegraphcontext");
        if (!doesFileExist(codeGraphContextDirectory)) continue;
        try {
            patchCodeGraphContextConstants(codeGraphContextDirectory);
            patchCodeGraphContextIgnore(codeGraphContextDirectory);
            patchCodeGraphContextFalkorDatabase(codeGraphContextDirectory);
        } catch {
            // Non-fatal if package patch cannot be applied
        }
    }
}

function ensureGlobalCodeGraphContext(options: MaterializeOptions): void {
    const codeGraphContextDirectory = path.join(options.home, ".codegraphcontext");
    mkdirSync(codeGraphContextDirectory, { recursive: true });
    const environmentFile = path.join(codeGraphContextDirectory, ".env");
    const existingEnvironment = doesFileExist(environmentFile) ? readFileSync(environmentFile, "utf8") : "";
    const environmentLines = existingEnvironment.split(LINE_SPLIT_PATTERN);
    let isFound = false;
    const requiredDirectories = CGC_IGNORE_DIRS.split(",");
    const updatedLines = environmentLines.map((line) => {
        if (IGNORE_DIRS_LINE_PATTERN.test(line)) {
            isFound = true;
            const existingDirectories = extractIgnoreDirectories(line);
            const set = new Set(existingDirectories.map((d) => d.trim()).filter(Boolean));
            for (const d of requiredDirectories) set.add(d.trim());
            return `IGNORE_DIRS="${Array.from(set).join(",")}"`;
        }
        return line;
    });
    if (!isFound) {
        if (updatedLines.length > 0 && updatedLines.at(-1) !== "") {
            updatedLines.push("");
        }
        updatedLines.push(`IGNORE_DIRS="${CGC_IGNORE_DIRS}"`);
    }
    const lastLine = updatedLines.at(-1);
    const nextEnvironment = `${updatedLines.join("\n")}${lastLine === "" ? "" : "\n"}`;
    if (nextEnvironment !== existingEnvironment) {
        atomicWriteSync(environmentFile, nextEnvironment);
    }

    const cgcIgnore = path.join(codeGraphContextDirectory, ".cgcignore");
    const existingIgnore = doesFileExist(cgcIgnore) ? readFileSync(cgcIgnore, "utf8") : "";
    const ignoreLines = new Set(existingIgnore.split(LINE_SPLIT_PATTERN));
    const missing = CGC_GLOBAL_PATTERNS.filter((p) => !ignoreLines.has(p));
    if (missing.length > 0) {
        const prefix = existingIgnore.length > 0 && !existingIgnore.endsWith("\n") ? "\n" : "";
        const header = "# CodeGraphContext universal ignore rules (AutoDev)\n";
        atomicWriteSync(cgcIgnore, `${existingIgnore}${prefix}${header}${missing.join("\n")}\n`);
    }

    ensureCodeGraphContextPackagePatches(options.home);
}

function roots(options: MaterializeOptions): string[] {
    const raw = process.env.AUTODEV_AGY_READ_ROOTS?.split(":").filter(Boolean) ?? [options.repositoryRoot];
    return [...new Set(raw.map((root) => (root === "~" ? options.home : root.startsWith("~/") ? path.join(options.home, root.slice(2)) : root)))];
}

function bootoutObsoleteLaunchLabels(launchd: LaunchdClient): void {
    for (const label of OBSOLETE_LAUNCH) {
        try {
            launchd.bootout(label);
        } catch (error) {
            writeErrorLine(`could not unload obsolete ${label}: ${errorMessage(error)}`);
        }
    }
}

function removeObsoleteRuntimeArtifacts(codexHome: string, home: string, hooks: string): void {
    const obsoletePaths = [
        ...OBSOLETE_PATHS.map((filePath) => path.join(home, filePath)),
        ...OBSOLETE_LAUNCH.map((label) => path.join(home, "Library", "LaunchAgents", `${label}.plist`)),
        path.join(hooks, OBSOLETE_DASHBOARD),
        ...OBSOLETE_RUNTIME_DATA_FILES.map((filePath) => path.join(codexHome, filePath)),
        path.join(hooks, "codex/lib/codex-spawn-tools.mjs"),
        path.join(hooks, "codex/lib/codex-state-collector.mjs"),
        path.join(hooks, "codex/lib/spawn-shim-mcp.mjs"),
        path.join(codexHome, "run", "autodev-otel-collector.pid"),
        // The ingress mode the router used to read before the telemetry cutover.
        path.join(codexHome, "otel-ingress.mode"),
        // Legacy command rules file before `.rulesync/permissions.jsonc` took over
        // Codex command rules as `rules/rulesync.rules`.
        path.join(codexHome, "rules", "default.rules")
    ];
    removeStalePaths(obsoletePaths, OBSOLETE_RUNTIME_PATH_REASON);
    removeStalePaths(
        OBSOLETE_HOOKS.map((name) => path.join(hooks, name)),
        "obsolete-runtime-hook"
    );
    removeStalePaths(
        OBSOLETE_COLLECTOR_HOOKS.map((name) => path.join(hooks, name)),
        "obsolete-runtime-hook"
    );
    removeStalePaths(
        OBSOLETE_DIRS.map((name) => path.join(hooks, name)),
        OBSOLETE_RUNTIME_DIRECTORY
    );
    // Claude reads skills through Codex's tools now, so its generated per-role
    // skill views have no reader.
    // The runtime tree once carried a lone copy of the orchestration skill's
    // SKILL.md without the references it names; skills are read only from their
    // installed link under `$HOME/.agents/skills`.
    removeStalePaths([path.join(codexHome, ".rulesync")], OBSOLETE_RUNTIME_DIRECTORY);
    removeStalePaths(
        OBSOLETE_ROLE_FILES.map((filePath) => path.join(codexHome, filePath)),
        OBSOLETE_RUNTIME_PATH_REASON
    );
    removeStalePaths([path.join(codexHome, "agents", "prompts")], OBSOLETE_RUNTIME_DIRECTORY);
    removeStalePaths([path.join(codexHome, OBSOLETE_CLAUDE_SKILL_VIEWS)], OBSOLETE_RUNTIME_DIRECTORY);
}

type FileTarget = (filePath: string) => string;

/**
The prefix of every manifest entry installed into the source generation.
*/
const RUNTIME_SOURCE_PREFIX = "runtime/src/";

/**
The Runtime manifest must list every module the installed tree imports.

The installer copies exactly the modules `RUNTIME_MODULES` lists, so a module
the list omits is absent from the installed tree, and nothing notices until a
service imports it at startup. The manifest is a property of the checkout
alone, so the install refuses the gap before it provisions a secret or
installs a dependency, and the tree builder refuses it again before it
publishes.
*/
export function assertRuntimeManifestClosed(repositoryRoot: string, modules: readonly string[] = RUNTIME_MODULES): void {
    const canCache = modules === RUNTIME_MODULES;
    const fingerprint = canCache ? computeRepositoryPathsFingerprint(repositoryRoot, modules) : undefined;
    if (fingerprint !== undefined && readRepositoryInstallCache(repositoryRoot).runtimeManifestClosed === fingerprint) {
        return;
    }
    const gaps = runtimeManifestGaps(repositoryRoot, modules);
    if (gaps.length > 0)
        throw new Error(
            `RUNTIME_MODULES is not closed under its imports, so the installed Runtime would fail to load; add these entries to runtime/src/platform/install-materializer.ts:\n${gaps.join("\n")}`
        );
    if (fingerprint === undefined) return;
    const latestCache = readRepositoryInstallCache(repositoryRoot);
    writeRepositoryInstallCache(repositoryRoot, {
        ...latestCache,
        runtimeManifestClosed: fingerprint
    });
}

/**
The canonical permission policy the installed Runtime reads, relative to the
installed source tree. It travels with the tree because the installed MCP
filesystem server resolves grants and denials from it.
*/
export const RUNTIME_PERMISSIONS_SOURCE = ".rulesync/permissions.jsonc";

/**
The installed Runtime source tree: every `runtime/src` manifest module at
its path under `$CODEX_HOME/src`, the mirror package manifest, and the
protected dependency closure the tree resolves Runtime's own dependencies
through (`runtime-dependency-closure.ts`).
*/
export function runtimeSourceTree(
    repositoryRoot: string,
    codexHome: string,
    nodeModules: string = runtimeDependencyClosure(repositoryRoot, codexHome)
): RuntimeSourceTree {
    assertRuntimeManifestClosed(repositoryRoot);
    const files = new Map<string, string | Buffer>();
    for (const filePath of RUNTIME_MODULES)
        if (filePath.startsWith(RUNTIME_SOURCE_PREFIX))
            files.set(filePath.slice(RUNTIME_SOURCE_PREFIX.length), readFileSync(path.join(repositoryRoot, filePath)));
    files.set(RUNTIME_PERMISSIONS_SOURCE, readFileSync(path.join(repositoryRoot, RUNTIME_PERMISSIONS_SOURCE)));
    const subagentEntries = readdirSync(path.join(repositoryRoot, SUBAGENTS_SOURCE), { withFileTypes: true });
    for (const entry of subagentEntries)
        if (entry.isFile() && entry.name.endsWith(".md")) {
            const filePath = path.join(SUBAGENTS_SOURCE, entry.name);
            files.set(filePath, readFileSync(path.join(repositoryRoot, filePath)));
        }
    files.set(
        "package.json",
        renderRuntimeMirrorPackage({
            runtimePackage: readRuntimePackageManifest(repositoryRoot),
            materialized: new Set<string>(RUNTIME_MODULES)
        })
    );
    return {
        files,
        nodeModules
    };
}

/**
Install the Runtime-owned files.

Everything outside `runtime/src` -- prompts and the vendored playtest core
-- is written file by file before the source tree changes, so the new tree
finds them in place. The source tree itself is published as one generation
and swapped in atomically: see `runtime-source-generation.ts`.
*/
function materializeRuntimeTree(
    repositoryRoot: string,
    codexHome: string,
    source: FileTarget,
    target: FileTarget,
    seedClosureFromHome?: string
): void {
    const files = RUNTIME_MODULES.filter((filePath) => !filePath.startsWith(RUNTIME_SOURCE_PREFIX));
    for (const filePath of files) materializeRuntimeFile(source(filePath), target(filePath), 0o644);
    // Another installer must not collect the closure before this publication
    // creates its source generation and links the two together.
    const installLease = tryAcquireRuntimeDirectoryLease(realpathSync(codexHome), "exclusive");
    if (installLease === null) {
        throw new Error("Another installer is publishing the Runtime tree at " + codexHome);
    }
    try {
        const { nodeModules } = materializeRuntimeDependencyClosure(repositoryRoot, codexHome, undefined, seedClosureFromHome);
        materializeRuntimeSourceGeneration(codexHome, runtimeSourceTree(repositoryRoot, codexHome, nodeModules));
        collectRuntimeDependencyClosures(codexHome, referencedRuntimeDependencyClosures(codexHome));
    } finally {
        closeSync(installLease);
    }
}

/**
The closures some retained source generation still resolves through: a
replaced generation keeps running long-lived sessions, so its closure stays
until the generation itself is collected.
*/
function referencedRuntimeDependencyClosures(codexHome: string): Set<string> {
    const referenced = new Set<string>();
    for (const name of readdirSync(codexHome)) {
        if (!name.startsWith(".src-")) continue;
        const closure = referencedRuntimeDependencyClosure(codexHome, path.join(codexHome, name, "node_modules"));
        if (closure) referenced.add(closure);
    }
    return referenced;
}

function materializeScripts(hooks: string, source: FileTarget): void {
    for (const name of HOOKS) {
        chmodSync(source(`scripts/${name}`), 0o755);
        materializeRuntimeFile(source(`scripts/${name}`), path.join(hooks, name), 0o755);
    }
    // Launchers are copies, never links into the checkout: a launcher decides
    // which Runtime tree every MCP server runs from.
    for (const name of MCP_LAUNCHERS) materializeRuntimeFile(source(`scripts/${name}`), path.join(hooks, name), 0o755);
}

/**
Install AutoDev's Codex command rules as regular-file copies.

Codex loads a rules entry only when it resolves to a file directly inside
`$CODEX_HOME/rules/`; anything else — a symlink into the checkout, for
example — is skipped silently. A symlinked `default.rules` left every rule
inert: `forbidden` commands ran, and the `allow` rule for `git add`/`git
commit` never lifted the workspace-write sandbox, so agents failed with
`.git/index.lock: Operation not permitted`. `docs/local-setup.md` records
the reproduction.
*/
export function materializeCommandRules(repositoryRoot: string, rules: string, rulesSource?: string): void {
    if (rulesSource) {
        for (const name of RULES) {
            materializeRuntimeFile(rulesSource, path.join(rules, name), 0o644);
        }
        return;
    }
    const projection = createCodexPermissionsSource(repositoryRoot);
    try {
        for (const name of RULES) {
            materializeRuntimeFile(projection.rulesSource, path.join(rules, name), 0o644);
        }
    } finally {
        rmSync(projection.root, { recursive: true, force: true });
    }
}

/**
Before the protected dependency closure, `$CODEX_HOME/node_modules` linked
the checkout's root `node_modules`, which let installed launchers resolve
MCP server binaries from the editable checkout. Nothing installed resolves
through it now; a link that is still there is removed.
*/
function removeCheckoutNodeModulesLink(codexHome: string): void {
    const link = path.join(codexHome, "node_modules");
    if (isSymlink(link)) unlinkSync(link);
}

function replaceSkillSymlinks(codexHome: string, skillsRoot: string, userSkills: string): void {
    const names = userLevelSkills(skillsRoot);
    removeStalePaths(staleUserSkillLinks(skillsRoot, userSkills, names), OBSOLETE_RUNTIME_PATH_REASON);
    for (const name of names) {
        for (const legacy of LEGACY_SKILL_DIRS) {
            const filePath = path.join(codexHome, legacy, name);
            if (doesFileExist(filePath) && !isSymlink(filePath)) throw new Error(`refusing to replace obsolete non-symlink skill path: ${filePath}`);
            if (isSymlink(filePath)) unlinkSync(filePath);
        }
        linkSkillSource(path.join(skillsRoot, name), path.join(userSkills, name));
    }
}

/**
Links in the user's skills directory that point into the canonical source
at a skill that is no longer user-level (deleted, or now repository-only).
A link to anything else is the user's own and is left alone.
*/
export function staleUserSkillLinks(skillsRoot: string, userSkills: string, userLevel: readonly string[]): string[] {
    if (!doesFileExist(userSkills)) return [];
    const keep = new Set(userLevel);
    return readdirSync(userSkills)
        .filter((name) => !keep.has(name))
        .map((name) => path.join(userSkills, name))
        .filter(
            (filePath) =>
                isSymlink(filePath) && path.dirname(path.resolve(path.dirname(filePath), readlinkSync(filePath))) === path.resolve(skillsRoot)
        );
}

/**
Whether the runtime has this skill installed from this canonical source.

A skill is not projected into the runtime the way a command is: the
installer links the canonical source into the user's skills directory, so
the runtime reads the canonical source itself rather than a copy of it.
That makes the link the runtime's observation of the skill -- when the link
holds this source, the runtime is running exactly this canonical source,
and when it does not, the runtime's skill is something else or is not
installed at all.

The layout of the user's skills directory is this module's to answer, so the
Control API asks it rather than repeating the path.
*/
export function doesInstalledSkillMatch(arguments_: { readonly repositoryRoot: string; readonly home: string; readonly name: string }): boolean {
    return doesSkillLinkMatch(
        path.join(arguments_.repositoryRoot, ".rulesync", "skills", arguments_.name),
        path.join(arguments_.home, ".agents", "skills", arguments_.name)
    );
}

/**
Apply the canonical MCP declaration to the runtime's applied state.

Three artifacts carry the MCP configuration the runtime applies: the bridge
catalogue the MCP bridge reads, the role contracts that say which server a
role may use, and the composed user configuration Codex reads. They are
written from one projection, so the applied state cannot be one file that
was updated and another that was not.

The composed configuration keeps the user's own MCP servers, because it is
composed with the configuration that is already there rather than over it.
*/
export function materializeMcpConfig(options: {
    readonly repositoryRoot: string;
    readonly codexHome: string;
    readonly codexMcpSource: string;
    readonly codexPermissionsSource?: string;
}): void {
    runBridgeMcpCatalogue(
        path.join(options.repositoryRoot, ".rulesync", "mcp.jsonc"),
        path.join(options.codexHome, "provider-runtime", "mcp-servers.json")
    );
    const configPath = path.join(options.codexHome, CONFIG_TOML_FILE);
    if (isSymlink(configPath)) throw new Error(`refusing-symlinked-user-config ${configPath}`);
    const permissionsProjection = options.codexPermissionsSource ? null : createCodexPermissionsSource(options.repositoryRoot);
    try {
        const permissionsSource = options.codexPermissionsSource ?? permissionsProjection!.configSource;
        runCompose(
            path.join(options.repositoryRoot, "config/config.autodev.toml"),
            options.codexMcpSource,
            path.join(options.repositoryRoot, SUBAGENTS_SOURCE, "orchestrator.md"),
            configPath,
            configPath,
            false,
            {
                bundledPlugins: listBundledPlugins(options.codexHome),
                permissionsSource
            }
        );
    } finally {
        if (permissionsProjection) {
            rmSync(permissionsProjection.root, { recursive: true, force: true });
        }
    }
}

/**
Apply the canonical hook declaration, projected from the declaration as it
is now.

The projection is generated from the canonical source rather than taken from
the install, so a declaration that changed since the last install is applied
as it stands. The generated projection is checked as well as written: a
generation that succeeded is not a projection that matches the source, and
the two are different facts.

Only the hooks feature is generated. The other features' projections are
left exactly as they are, because a declaration of hooks says nothing about
the skills or the commands a repository also projects.

Codex reads both `$CODEX_HOME/hooks.json` and the working project's
`.codex/hooks.json`. Projecting Codex hooks into this checkout as well as
the user level ran every Codex hook twice in AutoDev sessions (the root
bootstrap was injected 2-4 times per turn), so Codex hooks are written only
at user level by {@link writeCodexUserHooks}; `rulesync.jsonc` therefore
gives the `codexcli` target no `hooks` feature, and the repository
projection covers every other configured target.
*/

/**
Run the repository's `rulesync.jsonc` generation (or its `--check`), with
hooks projected for every configured target except the user-level ones.
*/
const REPOSITORY_RULESYNC_FINGERPRINT_PATHS = [
    "rulesync.jsonc",
    "rulesync.lock",
    "rulesync-npm.lock.json",
    "AGENTS.md",
    "CLAUDE.md",
    "GEMINI.md",
    ".rulesync",
    ".agents",
    ".agent",
    // Hash only RuleSync-owned `.claude` paths, never Claude Code's own
    // `.claude/worktrees` or `.claude/cache` directories.
    path.join(".claude", "commands"),
    path.join(".claude", "skills"),
    path.join(".claude", "rules"),
    path.join(".claude", "memories"),
    path.join(".claude", "agents"),
    path.join(".claude", "settings.json"),
    ".codex",
    ".cursor",
    ".gemini",
    ".opencode",
    ".roo",
    path.join(".github", "copilot-instructions.md"),
    path.join(".github", "instructions"),
    path.join(".github", "prompts"),
    path.join(".github", "skills"),
    path.join(".github", "hooks"),
    path.join(".github", "agents"),
    path.join(".github", "chatmodes")
] as const;

function computeRepositoryRulesyncFingerprint(repositoryRoot: string): string {
    return computeRepositoryPathsFingerprint(repositoryRoot, REPOSITORY_RULESYNC_FINGERPRINT_PATHS, [
        `rulesync:${readRulesyncPackageVersion(repositoryRoot)}`
    ]);
}

/**
The repository's Rulesync generation.

The per-target map in `rulesync.jsonc` is the only shape that can give a
shared output tree a single owner. `.agents/skills/` is read by Codex CLI
and Antigravity CLI alike, so a second writer would have to produce
byte-identical files, and a skill whose frontmatter one client reads and the
other ignores (such as `user-invocable`) makes that impossible. Naming the
owner per target keeps one writer per tree.

RuleSync reads that map itself. A run that names its targets or its
features replaces the map with a flat selection, and a flat selection cannot
express "this target owns that feature", so the repository runs the whole
configuration and lets RuleSync resolve the owners.
*/
export function generateRepositoryRulesync(
    repositoryRoot: string,
    options: {
        readonly check?: boolean;
    } = {}
): void {
    const configPath = path.join(repositoryRoot, "rulesync.jsonc");
    const isForceRulesync = process.env.AUTODEV_FORCE_RULESYNC === "1";
    if (!isForceRulesync) {
        const cache = readRepositoryInstallCache(repositoryRoot);
        const generateFingerprint = cache.rulesyncGenerate;
        if (generateFingerprint !== undefined && generateFingerprint === computeRepositoryRulesyncFingerprint(repositoryRoot)) {
            return;
        }
    }
    if (options.check !== true) {
        // The frozen sources are the input of the skills the configuration
        // declares, so they have to be materialized before the generation that
        // projects them.
        runRulesyncInstallFrozen(repositoryRoot);
    }
    runRulesyncGenerate(repositoryRoot, {
        configPath,
        check: options.check === true,
        silent: true
    });
    const postFingerprint = computeRepositoryRulesyncFingerprint(repositoryRoot);
    const latestCache = readRepositoryInstallCache(repositoryRoot);
    writeRepositoryInstallCache(repositoryRoot, {
        ...latestCache,
        rulesyncGenerate: postFingerprint
    });
}

/**
Render the Codex hooks file Rulesync projects for a user-level install.
*/
export function renderCodexUserHooks(repositoryRoot: string): string {
    const projectedHome = mkdtempSync(path.join(repositoryRoot, ".autodev-hooks-home-"));
    try {
        runRulesyncGenerate(
            repositoryRoot,
            {
                global: true,
                inputRoots: [path.join(repositoryRoot, ".rulesync")],
                targets: ["codexcli"],
                features: ["hooks"],
                silent: true
            },
            projectedHome
        );
        return withCodexHostArgument(readFileSync(path.join(projectedHome, ".codex", HOOKS_JSON), "utf8"));
    } finally {
        rmSync(projectedHome, { recursive: true, force: true });
    }
}

/**
Mark every projected Codex hook command with {@link CODEX_HOST_ARGUMENT}.

Codex runs on its own account and model, so nothing in a hook's payload says
the session is AutoDev's orchestrator root; the argument does, and only this
projection adds it (see `HookSessionOrigin`).
*/
function withCodexHostArgument(hooksJson: string): string {
    const projection = JSON.parse(hooksJson) as {
        hooks?: Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>>;
    };
    const handlers = Object.values(projection.hooks ?? {})
        .flat()
        .flatMap((group) => group.hooks ?? []);
    for (const handler of handlers) if (typeof handler.command === "string") handler.command = `${handler.command} ${CODEX_HOST_ARGUMENT}`;
    return `${JSON.stringify(projection, null, 2)}\n`;
}

/**
Write the user-level Codex hooks file and remove the repository projection
an earlier install left, which Codex would otherwise load a second time.
*/
export function writeCodexUserHooks(repositoryRoot: string, codexHome: string): void {
    materializeRuntimeContent(renderCodexUserHooks(repositoryRoot), path.join(codexHome, HOOKS_JSON), 0o644);
    rmSync(path.join(repositoryRoot, ".codex", HOOKS_JSON), { force: true });
}

/**
Install the user-level instruction files. A symlink at a target is replaced
by the file rather than written through.
*/
export function writeUserInstructions(options: { readonly repositoryRoot: string; readonly home: string; readonly codexHome: string }): void {
    for (const [relative, content] of renderUserInstructions(options.repositoryRoot))
        materializeRuntimeContent(content, userInstructionTarget(relative, options.home, options.codexHome), 0o644);
}

export function materializeCurrentHookProjections(options: { readonly repositoryRoot: string; readonly codexHome: string }): void {
    generateRepositoryRulesync(options.repositoryRoot);
    generateRepositoryRulesync(options.repositoryRoot, {
        check: true
    });
    writeCodexUserHooks(options.repositoryRoot, options.codexHome);
    syncHookTrust(path.join(options.codexHome, CONFIG_TOML_FILE), options.codexHome, options.repositoryRoot);
}

/**
Apply the canonical MCP declaration, projected from the declaration as it
is now.

The projection is generated from the canonical source rather than taken from
the install, so a declaration that changed since the last install is applied
as it stands.
*/
export function materializeCurrentMcpConfig(options: { readonly repositoryRoot: string; readonly codexHome: string }): void {
    const projection = createCodexMcpSource(options.repositoryRoot);
    const permissionsProjection = createCodexPermissionsSource(options.repositoryRoot);
    try {
        materializeCommandRules(options.repositoryRoot, path.join(options.codexHome, "rules"), permissionsProjection.rulesSource);
        materializeMcpConfig({
            repositoryRoot: options.repositoryRoot,
            codexHome: options.codexHome,
            codexMcpSource: projection.source,
            codexPermissionsSource: permissionsProjection.configSource
        });
    } finally {
        rmSync(permissionsProjection.root, { recursive: true, force: true });
        rmSync(projection.root, { recursive: true, force: true });
    }
}

function hasSameContent(source: string, target: string): boolean {
    try {
        return readFileSync(source).equals(readFileSync(target));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
    }
}

export function loadCodexCommands(repositoryRoot: string) {
    const commandState = new RuleSyncRepository(repositoryRoot).loadCommands();
    if (commandState.valid !== true) {
        throw new Error("Cannot load an absent or invalid RuleSync command catalog.");
    }
    return commandState.commands.filter((command) => command.targets.includes("*") || command.targets.includes("codexcli"));
}

/**
Project canonical RuleSync commands into `$CODEX_HOME/prompts/`.

Rulesync's `codexcli` commands feature is global-only and honors `$HOME`
rather than `$CODEX_HOME`, so we run rulesync with `$HOME` pointing at a
throwaway directory and copy each generated prompt into the real Codex home.
The directory is reconciled against canonical commands whose targets
include `codexcli` or `*`.

Returns the names of prompts whose installed content changed (added,
rewritten, or removed), sorted, so the caller can tell the user a running
Codex app must be restarted to see them.
*/
export function materializeCommands(options: Pick<MaterializeOptions, "repositoryRoot">, promptsDirectory: string): string[] {
    const codexCommands = loadCodexCommands(options.repositoryRoot);
    const catalog = new Set(codexCommands.map((command) => command.name));
    mkdirSync(promptsDirectory, { recursive: true, mode: 0o700 });
    const projectedHome = mkdtempSync(path.join(tmpdir(), "autodev-commands-home-"));
    try {
        runRulesyncGenerate(
            options.repositoryRoot,
            {
                global: true,
                inputRoots: [path.join(options.repositoryRoot, ".rulesync")],
                targets: ["codexcli"],
                features: ["commands"],
                silent: true
            },
            projectedHome
        );
        const projectedDirectory = path.join(projectedHome, ".codex", "prompts");
        let projectedFiles: string[];
        try {
            projectedFiles = readdirSync(projectedDirectory)
                .filter((entry) => entry.endsWith(".md"))
                .sort(compareStrings);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT" && codexCommands.length === 0) {
                projectedFiles = [];
            } else if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                throw new Error(`rulesync did not generate $CODEX_HOME/prompts under $HOME=${projectedHome}`);
            } else {
                throw error;
            }
        }
        const projectedNames = new Set(projectedFiles.map((entry) => entry.replace(MD_EXTENSION_PATTERN, "")));
        const updated: string[] = [];
        for (const entry of projectedFiles) {
            const name = entry.replace(MD_EXTENSION_PATTERN, "");
            if (!catalog.has(name)) throw new Error(`rulesync produced prompt "${name}" without a canonical Codex target`);
        }
        for (const command of codexCommands) {
            const name = command.name;
            if (!projectedNames.has(name)) throw new Error(`RuleSync command "${name}" produced no codexcli projection`);
            const projected = path.join(projectedDirectory, `${name}.md`);
            const target = path.join(promptsDirectory, `${name}.md`);
            if (!hasSameContent(projected, target)) updated.push(name);
            materializeRuntimeFile(projected, target, 0o644);
        }
        const staleEntries = readdirSync(promptsDirectory).filter(
            (entry) => entry.endsWith(".md") && !catalog.has(entry.replace(MD_EXTENSION_PATTERN, ""))
        );
        if (staleEntries.length > 0) {
            removeStalePaths(
                staleEntries.map((entry) => path.join(promptsDirectory, entry)),
                OBSOLETE_RUNTIME_PATH_REASON
            );
            updated.push(...staleEntries.map((entry) => entry.replace(MD_EXTENSION_PATTERN, "")));
        }
        return updated.sort(compareStrings);
    } finally {
        rmSync(projectedHome, { recursive: true, force: true });
    }
}

/**
Regenerate every command projection from the canonical
`.rulesync/commands/` source: the repository outputs `rulesync.jsonc`
configures (Claude Code, Copilot, Antigravity CLI), verified with
`--check`, and the user-level Codex prompts Rulesync only projects
globally. Returns the Codex prompts whose installed content changed.
*/
export function materializeCurrentCommandProjections(options: { readonly repositoryRoot: string; readonly codexHome: string }): string[] {
    generateRepositoryRulesync(options.repositoryRoot);
    generateRepositoryRulesync(options.repositoryRoot, {
        check: true
    });
    return materializeCommands({ repositoryRoot: options.repositoryRoot }, path.join(options.codexHome, "prompts"));
}

function loadShippedProviderConnectivity(providersFile: string): Readonly<Record<string, ShippedProviderConnectivity>> | null {
    if (!existsSync(providersFile)) return null;
    const parsed = parseJsoncObject(readFileSync(providersFile, "utf8"), providersFile);
    const providers = parsed.providers;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) return null;
    return providers as Record<string, ShippedProviderConnectivity>;
}

function composeAndLinkConfigs(options: MaterializeOptions, source: FileTarget): void {
    if (isSymlink(path.join(options.codexHome, "config.toml")))
        throw new Error(`refusing-symlinked-user-config ${path.join(options.codexHome, "config.toml")}`);
    const providersSource = source("config/providers.jsonc");
    const shippedProviders = loadShippedProviderConnectivity(providersSource);
    const migration = migrateLegacyRoutingConfig(options.codexHome, {
        repositoryRoot: options.repositoryRoot,
        ...(shippedProviders && {
            shippedProviders,
            knownProviders: new Set(Object.keys(shippedProviders).map((name) => name.trim().toLowerCase()))
        })
    });
    if (!migration.ok) {
        throw new Error(`Legacy routing migration failed (${migration.reason}): ${migration.diagnostic ?? "unknown error"}`);
    }
    linkRuntimeSource(providersSource, path.join(options.codexHome, "providers.jsonc"));
    writeCodexUserHooks(options.repositoryRoot, options.codexHome);
    writeUserInstructions(options);
    syncHookTrust(path.join(options.codexHome, CONFIG_TOML_FILE), options.codexHome, options.repositoryRoot);
}

function renderGlobalMcpIfNeeded(options: MaterializeOptions): void {
    const targets = installedGlobalMcpTargets();
    if (targets.length > 0)
        runRulesyncGenerate(
            options.repositoryRoot,
            {
                global: true,
                inputRoots: [path.join(options.repositoryRoot, ".rulesync")],
                targets,
                features: ["mcp"],
                silent: true
            },
            options.home
        );
}

export function applyClaudeDesktopMcpIfInstalled(options: { readonly home: string; readonly repositoryRoot: string }): void {
    // The Claude desktop app reads its own configuration file, not Claude
    // Code's, and it is not a RuleSync target. Its MCP registrations are
    // projected here from the same canonical declaration every other client
    // is projected from, so the desktop app reaches its backends through the
    // shared gateway as well.
    if (!isClaudeDesktopInstalled(options.home)) return;
    const configPath = claudeDesktopConfigPath(options.home);
    const servers = renderClaudeDesktopMcpServers(options.repositoryRoot);
    const result = writeClaudeDesktopMcpServers(configPath, servers);
    for (const name of result.preserved) writeLine(`Claude desktop MCP server left as the operator configured it: ${name}`);
    if (result.removed.length > 0) writeLine(`removed stale AutoDev Claude desktop MCP servers: ${result.removed.join(", ")}`);
    writeLine(`Claude desktop MCP servers projected onto the gateway adapter: ${result.written.join(", ")}`);
    // The app reads its MCP configuration when it starts, so an install that
    // changed it while the app was open is not loaded until the app restarts.
    writeLine("restart the Claude app to load its MCP registrations (it reads them when it starts)");
}

function applyAntigravityIfInstalled(options: MaterializeOptions, skillsRoot: string): void {
    if (options.materializeOnly || !findAgyBinary({ ...process.env, HOME: options.home }) || process.env.AUTODEV_SKIP_AGY_MCP === "1") return;
    updateAntigravityPermissions(
        path.join(options.home, ".gemini", "antigravity-cli", "settings.json"),
        roots(options),
        options.home,
        options.repositoryRoot
    );
    updateAntigravitySkills(path.join(options.home, ".gemini", "config", "skills.json"), skillsRoot, [
        path.join(options.repositoryRoot, "agents/skills"),
        path.join(options.repositoryRoot, "scripts/codex/skills")
    ]);
}

function renderLaunchAgentsFor(paths: LaunchAgentPaths): void {
    const values = resolveLaunchAgentValues(paths);
    for (const label of LAUNCH_LABELS)
        renderLaunchAgent(
            path.join(paths.repositoryRoot, `config/launchagents/${label}.plist`),
            path.join(paths.home, "Library", "LaunchAgents", `${label}.plist`),
            values
        );
}

function prepareRunLogs(codexHome: string): void {
    const runDirectory = path.join(codexHome, "run");
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    chmodSync(runDirectory, 0o700);
    for (const name of [
        "codex-autodev-console.launchd.out.log",
        "codex-autodev-console.launchd.err.log",
        "codex-model-router.launchd.out.log",
        "codex-model-router.launchd.err.log"
    ]) {
        const filePath = path.join(runDirectory, name);
        if (isSymlink(filePath)) throw new Error(`refusing symlinked router log path: ${filePath}`);
        if (!doesFileExist(filePath)) atomicWriteSync(filePath, "", { mode: 0o600 });
        chmodSync(filePath, 0o600);
    }
}

/**
Re-render the execution contract from the role subagents
(`.rulesync/subagents/*.md`) against the canonical MCP declaration. The result is written in place to
the repo's `config/execution-contract.json` and to its installed copy under
`$CODEX_HOME/config`. Idempotent: same inputs produce the same output.
*/
function renderAndMaterializeContract(repositoryRoot: string, target: FileTarget): void {
    const exitCode = runExecutionContract(
        path.join(repositoryRoot, SUBAGENTS_SOURCE),
        path.join(repositoryRoot, ".rulesync", "mcp.jsonc"),
        path.join(repositoryRoot, "config/execution-contract.json"),
        target("config/execution-contract.json")
    );
    if (exitCode !== 0) throw new Error(`render-execution-contract exited with status ${exitCode}`);
}

/**
The tools AutoDev exposes through the bundled Codex App tools plugin.

Plan mode instructs the model to call `request_user_input`; everything else
the plugin ships (thread create/fork/handoff/read/wait/list/archive,
automations) belongs to the one delegation surface, Codex's own
`multi_agent_v1__*` functions, and must not reach a model through `codex_app`.
*/
const CODEX_APP_ENABLED_TOOLS = ["request_user_input"] as const;

/**
Sentinel written under `$CODEX_HOME/autodev/`, outside the plugin cache that
Codex Desktop regenerates on startup. It is the durable record of what the
last install asserted and of the cache state that install found, so drift
introduced between installs is visible rather than silently re-fixed.
*/
const AUTODEV_CODEX_APP_SENTINEL_PATH = path.join("autodev", "codex-app-tools-state.json");
const AUTODEV_CODEX_APP_SENTINEL_TAG = "autodev-codex-app-tools-v1";

interface CodexAppVersionState {
    lastAssertedAt: string;
    /**
  Cache `enabled` flag observed before this install re-asserted it.
  */
    observedEnabled: boolean;
    /**
  Cache tool allowlist observed before this install re-asserted it.
  */
    observedTools: string[] | null;
    /**
  Whether this install had to repair drift in the plugin cache.
  */
    rewrotePluginCache: boolean;
}
interface CodexAppSentinel {
    sentinel: string;
    lastAssertedAt: string;
    /**
  Whether the most recent install found and repaired cache drift.
  */
    lastInstallRepairedDrift: boolean;
    versions: Record<string, CodexAppVersionState>;
}

/**
A sentinel with no usable prior state.
*/
function emptyCodexAppSentinel(): CodexAppSentinel {
    return {
        sentinel: AUTODEV_CODEX_APP_SENTINEL_TAG,
        lastAssertedAt: new Date(0).toISOString(),
        lastInstallRepairedDrift: false,
        versions: {}
    };
}

/**
Prior sentinel state, or a fresh one when it is absent or unrecognised.
*/
function loadCodexAppSentinel(sentinelPath: string): CodexAppSentinel {
    let parsed: Partial<CodexAppSentinel>;
    try {
        parsed = JSON.parse(readFileSync(sentinelPath, "utf8")) as Partial<CodexAppSentinel>;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return emptyCodexAppSentinel();
    }
    const versions = parsed?.versions;
    if (typeof versions !== "object" || !versions || parsed?.sentinel !== AUTODEV_CODEX_APP_SENTINEL_TAG || Array.isArray(versions))
        return emptyCodexAppSentinel();
    return {
        sentinel: AUTODEV_CODEX_APP_SENTINEL_TAG,
        lastAssertedAt: parsed.lastAssertedAt ?? new Date(0).toISOString(),
        lastInstallRepairedDrift: parsed.lastInstallRepairedDrift === true,
        versions
    };
}

/**
The `codex_app` server entry in a cached `.mcp.json`, or null when absent.
*/
function readCodexAppCacheEntry(configPath: string): {
    document: Record<string, unknown>;
    server: Record<string, unknown>;
} | null {
    let document: Record<string, unknown>;
    try {
        document = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
        throw error;
    }
    const servers = document.mcpServers;
    if (!servers || typeof servers !== "object") return null;
    const server = (servers as Record<string, unknown>).codex_app;
    if (!server || typeof server !== "object") return null;
    return { document, server: server as Record<string, unknown> };
}

/**
Re-assert one cached plugin version, returning what was observed before the
assertion and whether the cache had to be repaired.
*/
function assertCodexAppCacheVersion(configPath: string, now: string): CodexAppVersionState | null {
    const found = readCodexAppCacheEntry(configPath);
    if (!found) return null;
    const { document, server } = found;

    const isObservedEnabled = server.enabled === true;
    const observedTools = Array.isArray(server.enabled_tools)
        ? (server.enabled_tools as unknown[]).filter((tool): tool is string => typeof tool === "string")
        : null;
    const isToolsMatch =
        observedTools?.length === CODEX_APP_ENABLED_TOOLS.length && CODEX_APP_ENABLED_TOOLS.every((tool, index) => observedTools[index] === tool);

    // Re-assert unconditionally: Codex Desktop regenerates this cache on
    // startup, so "it was correct last install" is not evidence about now.
    const isRewrotePluginCache = !isObservedEnabled || !isToolsMatch;
    if (isRewrotePluginCache) {
        server.enabled = true;
        server.enabled_tools = [...CODEX_APP_ENABLED_TOOLS];
        atomicWriteSync(configPath, JSON.stringify(document, null, 2) + "\n");
    }

    return {
        lastAssertedAt: now,
        observedEnabled: isObservedEnabled,
        observedTools,
        rewrotePluginCache: isRewrotePluginCache
    };
}

/**
Cached plugin version directories, newest-first order not required.
*/
function codexAppCacheVersions(cacheRoot: string): string[] {
    try {
        return readdirSync(cacheRoot).filter((entry) => {
            try {
                return lstatSync(path.join(cacheRoot, entry)).isDirectory();
            } catch {
                return false;
            }
        });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
}

/**
Idempotently re-assert the `codex_app` MCP server gates inside every cached
version of the bundled `codex-app-tools` plugin, then record the outcome in
the sentinel.

Codex Desktop rewrites this cache on startup, so the assertion is
unconditional: each install compares the cache against the declared
`enabled`/`enabled_tools` state, repairs any difference, and writes the
sentinel whether or not a repair was needed. The sentinel is a record, never
a short-circuit. The user-level gate itself is declared in
`config/config.autodev.toml` and re-asserted by `compose`.
*/
export function ensureCodexAppMcpServerEnabled(codexHome: string): void {
    const cacheRoot = path.join(codexHome, "plugins", "cache", "openai-bundled", "codex-app-tools");
    const versions = codexAppCacheVersions(cacheRoot);
    if (versions.length === 0) return;

    const sentinelPath = path.join(codexHome, AUTODEV_CODEX_APP_SENTINEL_PATH);
    const sentinel = loadCodexAppSentinel(sentinelPath);
    const now = new Date().toISOString();

    let isRepairedDrift = false;
    for (const version of versions) {
        const state = assertCodexAppCacheVersion(path.join(cacheRoot, version, ".mcp.json"), now);
        if (!state) continue;
        sentinel.versions[version] = state;
        isRepairedDrift ||= state.rewrotePluginCache;
    }

    // Written on every install, including clean ones, so the next install can
    // tell "Codex rewrote the cache again" from "nothing touched it".
    sentinel.lastAssertedAt = now;
    sentinel.lastInstallRepairedDrift = isRepairedDrift;
    mkdirSync(path.dirname(sentinelPath), { recursive: true, mode: 0o700 });
    atomicWriteSync(sentinelPath, JSON.stringify(sentinel, null, 2) + "\n");
}

/**
Install the approved command catalogue in every Runtime home that runs a
Commands MCP: the AutoDev home serves provider sessions, the Codex home the
ChatGPT gateway. It lives beside the execution contract, in the Runtime's own
configuration, outside every workspace. The checkout's copy is only a
proposal: it replaces the approved one only when the operator approved exactly
that revision (command-catalogue-approval.ts).
*/
function approveCommandCatalogue(options: MaterializeOptions, runtimeHomes: readonly string[]): void {
    const pending = Array.from(new Set(runtimeHomes.map((home) => path.resolve(home))), (home) =>
        applyCommandCatalogueApproval(options.repositoryRoot, home, {
            approvedDigest: options.approvedCommandCatalogue
        })
    ).filter((approval) => approval.state === "pending");
    for (const approval of pending) writeErrorLine(pendingCommandCatalogueMessage(approval));
}

/*
The Claude desktop app's own MCP configuration.
*/
/**
The Claude desktop app's own MCP configuration. It does not read Claude
Code's `~/.claude.json`: the app owns
`$HOME/Library/Application Support/Claude/claude_desktop_config.json` and
reads the `mcpServers` map from it. The app only starts servers it launches
itself, so an entry with a URL and no command is skipped by the app.
*/
export const CLAUDE_DESKTOP_CONFIG_RELATIVE = path.join("Library", "Application Support", "Claude", "claude_desktop_config.json");

/**
The canonical declaration section that describes the desktop app's
projection. RuleSync has no target for the desktop app, so the installer
renders this section itself from the same `.rulesync/mcp.jsonc` source the
other clients are projected from.
*/
export const CLAUDE_DESKTOP_MCP_TARGET = "claudedesktop";

const MCP_SOURCE_RELATIVE = path.join(".rulesync", "mcp.jsonc");

export interface ClaudeDesktopMcpServer {
    readonly command: string;
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
}

export type ClaudeDesktopMcpServers = Readonly<Record<string, ClaudeDesktopMcpServer>>;

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
The desktop app's configuration file inside the given home directory.
*/
export function claudeDesktopConfigPath(home: string): string {
    return path.join(home, CLAUDE_DESKTOP_CONFIG_RELATIVE);
}

/**
Whether the Claude desktop app is installed on this machine. The app bundle
is the authority; a configuration file without the bundle is left alone,
because writing to it would only prepare a client that cannot run.
*/
export function isClaudeDesktopInstalled(home: string, appRoots: readonly string[] = ["/Applications", path.join(home, "Applications")]): boolean {
    return appRoots.some((root) => existsSync(path.join(root, "Claude.app")));
}

function serverEntry(value: unknown): ClaudeDesktopMcpServer | null {
    if (!isJsonObject(value)) return null;
    const command = value.command;
    if (typeof command !== "string" || command.length === 0) return null;
    const arguments_ = Array.isArray(value.args) ? value.args.filter((entry): entry is string => typeof entry === "string") : [];
    const environment = isJsonObject(value.env)
        ? (Object.fromEntries(Object.entries(value.env).filter(([, entry]) => typeof entry === "string")) as Record<string, string>)
        : undefined;
    return environment === undefined ? { command, args: arguments_ } : { command, args: arguments_, env: environment };
}

/**
The gateway-facing registrations the desktop app is enrolled with, rendered
from the canonical declaration: the shared `mcpServers` map with this
target's overrides applied (a `null` override removes a server). Only
servers the app can launch itself are projected, because the app skips a
server that has a URL and no command.
*/
export function renderClaudeDesktopMcpServers(repositoryRoot: string): ClaudeDesktopMcpServers {
    const sourcePath = path.join(repositoryRoot, MCP_SOURCE_RELATIVE);
    if (!existsSync(sourcePath)) throw new Error(`Missing canonical MCP declaration: ${sourcePath}`);
    const parsed = parseJsoncObject(readFileSync(sourcePath, "utf8"), sourcePath);
    const shared = isJsonObject(parsed.mcpServers) ? parsed.mcpServers : {};
    const target = isJsonObject(parsed[CLAUDE_DESKTOP_MCP_TARGET]) ? parsed[CLAUDE_DESKTOP_MCP_TARGET] : undefined;
    const overrides = target && isJsonObject(target.mcpServers) ? target.mcpServers : {};
    const merged: Record<string, unknown> = { ...shared };
    for (const [name, override] of Object.entries(overrides)) {
        if (override === null) delete merged[name];
        else merged[name] = override;
    }
    const servers: Record<string, ClaudeDesktopMcpServer> = {};
    for (const name of Object.keys(merged).sort(compareStrings)) {
        const entry = serverEntry(merged[name]);
        if (entry) servers[name] = entry;
    }
    return servers;
}

function readConfigObject(configPath: string): JsonObject {
    if (!existsSync(configPath)) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
        throw new Error(`Claude desktop configuration is not readable JSON: ${configPath}`);
    }
    if (!isJsonObject(parsed)) throw new Error(`Claude desktop configuration is not a JSON object: ${configPath}`);
    return parsed;
}

function isSameEntry(actual: unknown, expected: ClaudeDesktopMcpServer): boolean {
    const entry = serverEntry(actual);
    if (
        !entry ||
        entry.command !== expected.command ||
        entry.args.length !== expected.args.length ||
        entry.args.some((value, index) => value !== expected.args[index])
    )
        return false;
    const actualEnvironment = entry.env ?? {};
    const expectedEnvironment = expected.env ?? {};
    const actualKeys = Object.keys(actualEnvironment).sort(compareStrings);
    const expectedKeys = Object.keys(expectedEnvironment).sort(compareStrings);
    if (actualKeys.length !== expectedKeys.length) return false;
    return actualKeys.every((key, index) => key === expectedKeys[index] && actualEnvironment[key] === expectedEnvironment[key]);
}

const AUTODEV_GATEWAY_MCP_LAUNCH_PATTERN = /run-autodev-mcp\.sh["']?\s+[A-Za-z0-9_-]+\s*$/u;

/**
Whether a desktop app MCP entry is an AutoDev-managed gateway launcher
(`run-autodev-mcp.sh <server>`) rather than an operator-configured server.
*/
function isManagedGatewayMcpEntry(value: unknown): boolean {
    const entry = serverEntry(value);
    return (
        entry !== null &&
        entry.command === "bash" &&
        entry.args.length === 2 &&
        entry.args[0] === "-lc" &&
        AUTODEV_GATEWAY_MCP_LAUNCH_PATTERN.test(entry.args[1] ?? "")
    );
}

export interface ClaudeDesktopMcpDrift {
    /**
    Managed servers that are absent from the file or differ from the projection.
    */
    readonly missing: readonly string[];
    /**
    Retired or excluded AutoDev-managed gateway registrations still present in
    the file that must be removed.
    */
    readonly stale: readonly string[];
    /**
    Servers the operator configured themselves, left in place.
    */
    readonly foreign: readonly string[];
}

/**
The drift between the desktop app's configuration file and the projection.
*/
export function claudeDesktopMcpDrift(configPath: string, expected: ClaudeDesktopMcpServers): ClaudeDesktopMcpDrift {
    const config = readConfigObject(configPath);
    const servers = isJsonObject(config.mcpServers) ? config.mcpServers : {};
    const missing = Object.keys(expected)
        .sort(compareStrings)
        .filter((name) => {
            const expectedServer = expected[name];
            return !expectedServer || !isSameEntry(servers[name], expectedServer);
        });
    const stale: string[] = [];
    const foreign: string[] = [];
    for (const name of Object.keys(servers).sort(compareStrings)) {
        if (Object.hasOwn(expected, name)) continue;
        if (isManagedGatewayMcpEntry(servers[name])) stale.push(name);
        else foreign.push(name);
    }
    return { missing, stale, foreign };
}

export interface ClaudeDesktopMcpWriteResult {
    /**
    The managed servers written into the file.
    */
    readonly written: readonly string[];
    /**
    The operator's own servers, left untouched.
    */
    readonly preserved: readonly string[];
    /**
    Retired or excluded AutoDev-managed gateway servers removed from the file.
    */
    readonly removed: readonly string[];
}

/**
Project the gateway-facing registrations into the desktop app's own
configuration file. Every other key in the file -- the app's preferences,
its workspace paths -- is preserved, and so is any MCP server the operator
configured themselves; stale AutoDev-managed gateway entries are removed.
*/
export function writeClaudeDesktopMcpServers(configPath: string, servers: ClaudeDesktopMcpServers): ClaudeDesktopMcpWriteResult {
    const config = readConfigObject(configPath);
    const existing = isJsonObject(config.mcpServers) ? config.mcpServers : {};
    const projected: JsonObject = {};
    const preserved: string[] = [];
    const removed: string[] = [];
    for (const [name, value] of Object.entries(existing)) {
        if (Object.hasOwn(servers, name)) projected[name] = servers[name];
        else if (isManagedGatewayMcpEntry(value)) removed.push(name);
        else {
            projected[name] = value;
            preserved.push(name);
        }
    }
    for (const name of Object.keys(servers).sort(compareStrings)) {
        if (!Object.hasOwn(projected, name)) projected[name] = servers[name];
    }
    config.mcpServers = projected;
    atomicWriteSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    return {
        written: Object.keys(servers).sort(compareStrings),
        preserved: preserved.sort(compareStrings),
        removed: removed.sort(compareStrings)
    };
}

export interface ClaudeDesktopMcpCheck {
    /**
    Whether the desktop app is installed on this machine, and therefore
    enrolled at all.
    */
    readonly checked: boolean;
    /**
    Whether the app's configuration carries the projection.
    */
    readonly ok: boolean;
    /**
    The lines the installer reports: a managed server that is absent or
    differs is drift, and a server the operator configured themselves is
    reported and left in place.
    */
    readonly lines: readonly string[];
}

/**
The read-only drift check for the desktop app's MCP registrations.
*/
export function claudeDesktopMcpCheck(options: {
    readonly home: string;
    readonly repositoryRoot: string;
    readonly appRoots?: readonly string[];
}): ClaudeDesktopMcpCheck {
    if (!isClaudeDesktopInstalled(options.home, options.appRoots)) return { checked: false, ok: true, lines: [] };
    const configPath = claudeDesktopConfigPath(options.home);
    let expected: ClaudeDesktopMcpServers;
    try {
        expected = renderClaudeDesktopMcpServers(options.repositoryRoot);
    } catch (error) {
        return { checked: true, ok: false, lines: [`unreadable Claude desktop MCP projection: ${errorMessage(error)}`] };
    }
    let drift: ClaudeDesktopMcpDrift;
    try {
        drift = claudeDesktopMcpDrift(configPath, expected);
    } catch (error) {
        return { checked: true, ok: false, lines: [`unreadable Claude desktop configuration ${configPath}: ${errorMessage(error)}`] };
    }
    const lines: string[] = drift.foreign.map((name) => `Claude desktop MCP server left as the operator configured it: ${name}`);
    if (drift.missing.length > 0) {
        lines.push(`missing-or-drifted Claude desktop MCP servers: ${drift.missing.join(", ")}`);
    }
    if (drift.stale.length > 0) {
        lines.push(`stale Claude desktop MCP servers: ${drift.stale.join(", ")}`);
    }
    if (drift.missing.length > 0 || drift.stale.length > 0) {
        return { checked: true, ok: false, lines };
    }
    lines.push(`ok Claude desktop MCP servers (${configPath})`);
    return { checked: true, ok: true, lines };
}

export function materializeInstallation(options: MaterializeOptions): void {
    const hooks = path.join(options.codexHome, "hooks"),
        rules = path.join(options.codexHome, "rules"),
        prompts = path.join(options.codexHome, "prompts"),
        userSkills = path.join(options.home, ".agents", "skills"),
        skillsRoot = path.join(options.repositoryRoot, ".rulesync", "skills");
    const launchd = new LaunchdClient();
    bootoutObsoleteLaunchLabels(launchd);
    removeObsoleteRuntimeArtifacts(options.codexHome, options.home, hooks);
    removeCheckoutNodeModulesLink(options.codexHome);
    const source: FileTarget = (filePath) => path.join(options.repositoryRoot, filePath);
    const target: FileTarget = (filePath) => runtimeTarget(filePath, options.codexHome, hooks);
    materializeRuntimeTree(options.repositoryRoot, options.codexHome, source, target);
    materializeScripts(hooks, source);
    const permissionsProjection = createCodexPermissionsSource(options.repositoryRoot);
    try {
        materializeCommandRules(options.repositoryRoot, rules, permissionsProjection.rulesSource);
        replaceSkillSymlinks(options.codexHome, skillsRoot, userSkills);
        materializeMcpConfig({
            repositoryRoot: options.repositoryRoot,
            codexHome: options.codexHome,
            codexMcpSource: options.codexMcpSource,
            codexPermissionsSource: permissionsProjection.configSource
        });
    } finally {
        rmSync(permissionsProjection.root, { recursive: true, force: true });
    }
    generateRepositoryRulesync(options.repositoryRoot);
    const updatedPrompts = materializeCommands(options, prompts);
    // The Codex desktop app reads $CODEX_HOME/prompts once, when its window
    // loads, and never re-reads it: an install that changed a prompt while the
    // app was open left `/prompts:<name>` expanding the old text.
    if (updatedPrompts.length > 0)
        writeLine(
            `updated Codex prompts: ${updatedPrompts.join(", ")} -- restart the Codex app to load them (it reads prompts only when its window opens)`
        );
    runRulesyncGitignore(options.repositoryRoot);
    ensureGlobalGitExcludes(options);
    ensureGlobalRepomixConfig(options);
    ensureGlobalCodeGraphContext(options);
    ensureBootstrapScript(options);
    composeAndLinkConfigs(options, source);
    ensureCodexAppMcpServerEnabled(options.codexHome);
    renderAndMaterializeContract(options.repositoryRoot, target);
    renderGlobalMcpIfNeeded(options);
    applyClaudeDesktopMcpIfInstalled({ home: options.home, repositoryRoot: options.repositoryRoot });
    applyAntigravityIfInstalled(options, skillsRoot);
    renderLaunchAgentsFor({
        repositoryRoot: options.repositoryRoot,
        home: options.home,
        codexHome: options.codexHome
    });
    prepareRunLogs(options.codexHome);
    const autodevHome = options.autodevHome ?? resolveAutodevHome(process.env, options.home);
    if (path.resolve(autodevHome) !== path.resolve(options.codexHome)) {
        const autodevHooks = path.join(autodevHome, "hooks");
        removeCheckoutNodeModulesLink(autodevHome);
        materializeRuntimeTree(
            options.repositoryRoot,
            autodevHome,
            source,
            (filePath) => runtimeTarget(filePath, autodevHome, autodevHooks),
            options.codexHome
        );
        materializeScripts(autodevHooks, source);
        materializeRuntimeFile(source("config/execution-contract.json"), path.join(autodevHome, "config", "execution-contract.json"), 0o644);
        prepareRunLogs(autodevHome);
    }
    const consumerEnvironment: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: options.home,
        CODEX_HOME: options.codexHome,
        AUTODEV_HOME: autodevHome
    };
    reconcileConsumerConfigHome({
        home: options.home,
        codexHome: options.codexHome,
        autodevHome,
        environment: consumerEnvironment
    });
    approveCommandCatalogue(options, [options.codexHome, autodevHome]);
    // The MiniMax Code provider runs against the profile in the AutoDev home,
    // wherever that home is, so the profile is materialized either way. The
    // operator's standalone profile is enrolled from the same rendering.
    const mcode = reconcileMcodeProfiles({
        repositoryRoot: options.repositoryRoot,
        autodevHome,
        home: options.home
    });
    for (const conflict of mcode.operator.conflicts) writeLine(`MiniMax Code operator profile not fully enrolled: ${conflict}`);
    applyClaudeCodeTelemetryIfInstalled(options, autodevHome);
}

/**
Initialize persistent consumer configuration files under `$AUTODEV_HOME/config/`
if absent and migrate legacy discovery roots without overwriting existing settings.
*/
export function reconcileConsumerConfigHome(options: {
    readonly home: string;
    readonly codexHome: string;
    readonly autodevHome: string;
    readonly environment?: NodeJS.ProcessEnv;
}): void {
    const consumerEnvironment: NodeJS.ProcessEnv = options.environment ?? {
        ...process.env,
        HOME: options.home,
        CODEX_HOME: options.codexHome,
        AUTODEV_HOME: options.autodevHome
    };
    ensureConsumerConfigFile({ environment: consumerEnvironment, home: options.home });
    ensureWorkspaceCatalogFile(writableWorkspaceCatalogFilePath(consumerEnvironment, options.home));
    const legacyRootsPath = path.join(options.codexHome, "mcp-gateway", "external-workspace-roots.json");
    if (existsSync(legacyRootsPath)) {
        try {
            const parsedLegacy = JSON.parse(readFileSync(legacyRootsPath, "utf8")) as { roots?: unknown };
            if (Array.isArray(parsedLegacy.roots)) {
                const validRoots = parsedLegacy.roots.filter((value): value is string => typeof value === "string" && path.isAbsolute(value));
                if (validRoots.length > 0) {
                    const current = loadEffectiveConsumerConfig({ environment: consumerEnvironment, home: options.home });
                    const merged = Array.from(new Set([...current.discovery.roots, ...validRoots]));
                    if (merged.length > current.discovery.roots.length) {
                        updateConsumerConfig({ discovery: { roots: merged } }, { environment: consumerEnvironment, home: options.home });
                    }
                }
            }
        } catch {
            // Preserve invalid legacy roots files untouched; discovery reads valid config.
        }
    }
}

/**
Enable Claude Code's native OTel exporter in the operator's user settings,
so standalone Claude Code sessions report to OpenLIT themselves.
*/
function applyClaudeCodeTelemetryIfInstalled(options: MaterializeOptions, autodevHome: string): void {
    if (options.materializeOnly || !isCommandAvailable("claude")) return;
    const conflicts = reconcileClaudeCodeTelemetry(path.join(options.home, ".claude", "settings.json"), claudeCodeHeadersHelperCommand(autodevHome));
    for (const conflict of conflicts) writeLine(`Claude Code native telemetry left as the operator configured it: ${conflict}`);
}
function doesFileExist(filePath: string): boolean {
    try {
        lstatSync(filePath);
        return true;
    } catch {
        return false;
    }
}
function isSymlink(filePath: string): boolean {
    try {
        return lstatSync(filePath).isSymbolicLink();
    } catch {
        return false;
    }
}

if (isEntryPoint(import.meta.url)) {
    try {
        const environment = process.env;
        const repositoryRoot = environment.AUTODEV_REPO_ROOT ?? path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));
        const home = environment.HOME ?? homedir();
        const codexHome = environment.CODEX_HOME ?? path.join(home, ".codex");
        const mcp = environment.AUTODEV_CODEX_MCP_SOURCE;
        if (!mcp) throw new Error("AUTODEV_CODEX_MCP_SOURCE is required");
        materializeInstallation({
            repositoryRoot,
            home,
            codexHome,
            materializeOnly: environment.AUTODEV_MATERIALIZE_ONLY === "1",
            codexMcpSource: mcp
        });
    } catch (error) {
        writeErrorLine(`install-materializer: ${errorMessage(error)}`);
        process.exitCode = 1;
    }
}
