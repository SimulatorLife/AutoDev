import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    rmSync,
    statSync,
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
import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { parseRuleSyncFrontmatter } from "@simulatorlife/autodev-data/rulesync-parser";
import { SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { writeExecutionContractToFile } from "@simulatorlife/autodev-runtime/config";
import { autodevHome as resolveAutodevHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { findAgyBinary, findCopilotBinary, resolveCommandOnPath } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import type { RuntimeSourceTree } from "../shared/runtime-source-release.ts";
import { compareStrings } from "../shared/sorting.ts";
import { updateAntigravityPermissions, updateAntigravitySkills } from "./antigravity-settings.ts";
import { applyClaudeDesktopMcpIfInstalled } from "./claude-desktop-mcp.ts";
import { readCheckoutCommandCatalogue } from "./command-catalogue-install.ts";
import { materializeCodexRulesAndMcp, syncHookTrust, writeCodexUserHooks, writeUserInstructions } from "./install-codex-projections.ts";
import {
    applyAntigravityNativeSessionHooksIfInstalled,
    applyClaudeCodeTelemetryIfInstalled,
    applyCopilotNativeSessionHooksIfInstalled,
    applyMcodeProfiles,
    renderLaunchAgentsFor
} from "./install-host-integrations.ts";
import { publishRuntimeSourceTree } from "./install-runtime-closure.ts";
import { LaunchdClient } from "./macos/launchd.ts";
import { runtimeDependencyClosure } from "./runtime-dependency-closure.ts";
import {
    computeRepositoryPathsFingerprint as computeRepositoryPathsFingerprint,
    doesFileExist,
    doesSkillLinkMatch,
    isSymlink,
    linkRuntimeSource,
    linkSkillSource,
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
import { resolveRuntimeModuleClosure } from "./runtime-module-closure.ts";
import { removeStalePaths } from "./runtime-reconciliation.ts";
import { resolveUserLevelSkillSource, userLevelSkills, userSkillDirectories } from "./user-level-skills.ts";

const OBSOLETE_RUNTIME_PATH_REASON = "obsolete-runtime-path";

// Public Runtime exports are installed except the checkout-only CLI/barrel surfaces.
// Independently launched modules and non-imported assets have explicit roots;
// everything they import is discovered transitively.
const CHECKOUT_ONLY_RUNTIME_EXPORTS = new Set([
    ".",
    "./cli",
    "./cli/autodev",
    "./cli/development",
    "./cli/opencli-version",
    "./hooks",
    "./mcp",
    "./playtesting",
    "./providers",
    "./router"
]);
const RUNTIME_INSTALL_ROOTS = [
    "runtime/src/playtesting/mcp-main.ts",
    "runtime/src/playtesting/statistics/PYTHON_README.md",
    "runtime/src/playtesting/statistics/pyproject.toml",
    "runtime/src/playtesting/statistics/uv.lock",
    "runtime/src/playtesting/statistics/python_script/__main__.py",
    "runtime/src/playtesting/statistics/python_script/analysis.py",
    "runtime/src/playtesting/statistics/python_script/library_versions.py",
    "runtime/src/router/ingress-main.ts",
    "runtime/src/platform/claude-code-telemetry.ts",
    "runtime/src/cli/config.ts",
    "runtime/src/cli/workspaces.ts",
    "runtime/src/cli/mcp-gateway-service.ts",
    "runtime/src/hooks/skill-read-telemetry.ts",
    "runtime/src/hooks/session-start.ts",
    "runtime/src/platform/verify-deployed-usage.ts",
    "runtime/src/hooks/block-ccc-cli.ts",
    "runtime/src/hooks/role-sandbox.ts",
    // Confined backend commands resolve this launcher by filesystem path.
    "runtime/src/mcp/launcher.ts",
    // Standalone clients launch this backend through the Runtime MCP launcher.
    "runtime/src/mcp/code-graph-main.ts",
    // The LSP MCP server starts in this directory and reads its configuration there.
    "runtime/src/mcp/lsp-mcp/lsp-mcp.json",
    // The installer syncs CocoIndex Code from this hash-locked project, and the
    // launcher resolves its environment from the lockfile digest.
    "runtime/src/shared/cocoindex-code/pyproject.toml",
    "runtime/src/shared/cocoindex-code/uv.lock",
    "runtime/src/mcp/commands-main.ts",
    "runtime/src/mcp/autodev-main.ts",
    "runtime/src/hooks/native-session.ts"
] as const;

export function runtimeModules(repositoryRoot: string): string[] {
    const runtimePackage = readRuntimePackageManifest(repositoryRoot) as { exports: Record<string, unknown> };
    const installRoots: string[] = [...RUNTIME_INSTALL_ROOTS];
    for (const [subpath, target] of Object.entries(runtimePackage.exports)) {
        if (typeof target !== "string" || !target.startsWith("./src/")) {
            throw new Error(`Runtime export outside installation scope: ${subpath}`);
        }
        if (CHECKOUT_ONLY_RUNTIME_EXPORTS.has(subpath)) continue;
        installRoots.push("runtime/" + target.slice(2));
    }
    return resolveRuntimeModuleClosure(repositoryRoot, installRoots, runtimePackage);
}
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
    ".codex/antigravity-claude-gpt.config.toml",
    ".codex/codex-model-routing.json"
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
const OBSOLETE_RUNTIME_DIRECTORY = "obsolete-runtime-directory";
const CONFIG_TOML_FILE = "config.toml";

interface MaterializeOptions {
    repositoryRoot: string;
    home: string;
    codexHome: string;
    autodevHome?: string;
    materializeOnly: boolean;
    codexMcpSource: string;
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

const LINE_SPLIT_PATTERN = /\r?\n/u;
const MD_EXTENSION_PATTERN = /\.md$/u;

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
    return [".repomixignore", ...REPOMIX_CONFIG_CANDIDATES].some((relative) => doesFileExist(path.join(options.repositoryRoot, relative)));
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

export const UNIVERSAL_GIT_EXCLUDES = [
    ".repograph/",
    ".repomix/",
    "repomix-output.*",
    "repomix-output-*/",
    ".repomix-output.*",
    ".repomixignore",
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

export const REPOMIX_CUSTOM_PATTERNS = [
    "**/.repomix/**",
    "**/repomix-output.*",
    "**/.repomix-output.*",
    "**/repomix-output-*/**",
    "**/.repomixignore",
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
    if (missing.length === 0) return;
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    const header = "# AutoDev universal exclusions (Repomix and caches)\n";
    atomicWriteSync(excludesFile, `${existing}${prefix}${header}${missing.join("\n")}\n`);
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
    const modules = runtimeModules(repositoryRoot);
    const files = new Map<string, string | Buffer>();
    for (const filePath of modules)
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
            materialized: new Set(modules)
        })
    );
    return {
        files,
        nodeModules
    };
}

/**
Install the Runtime-owned files.

Everything outside `runtime/src` -- prompts, scripts and configuration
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
    const files = runtimeModules(repositoryRoot).filter((filePath) => !filePath.startsWith(RUNTIME_SOURCE_PREFIX));
    for (const filePath of files) materializeRuntimeFile(source(filePath), target(filePath), 0o644);
    publishRuntimeSourceTree(
        repositoryRoot,
        codexHome,
        (nodeModules) => runtimeSourceTree(repositoryRoot, codexHome, nodeModules),
        seedClosureFromHome
    );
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

export function replaceSkillSymlinks(codexHome: string, skillsRoot: string, userSkills: readonly string[]): void {
    const names = userLevelSkills(skillsRoot);
    removeStalePaths(staleUserSkillLinks(skillsRoot, userSkills, names), OBSOLETE_RUNTIME_PATH_REASON);
    for (const name of names) {
        for (const legacy of LEGACY_SKILL_DIRS) {
            const filePath = path.join(codexHome, legacy, name);
            if (doesFileExist(filePath) && !isSymlink(filePath)) throw new Error(`refusing to replace obsolete non-symlink skill path: ${filePath}`);
            if (isSymlink(filePath)) unlinkSync(filePath);
        }
        for (const userSkillsDirectory of userSkills) {
            linkSkillSource(resolveUserLevelSkillSource(skillsRoot, name), path.join(userSkillsDirectory, name));
        }
    }
}

/**
Links in user skill directories that point into the canonical source at a
skill that is no longer user-level (deleted, or now repository-only). A link
to anything else is the user's own and is left alone.
*/
export function staleUserSkillLinks(skillsRoot: string, userSkills: readonly string[], userLevel: readonly string[]): string[] {
    const keep = new Set(userLevel);
    const canonicalParent = path.resolve(skillsRoot);
    const curatedParent = path.resolve(skillsRoot, ".curated");
    return userSkills.flatMap((userSkillsDirectory) => {
        if (!doesFileExist(userSkillsDirectory)) return [];
        return readdirSync(userSkillsDirectory)
            .filter((name) => !keep.has(name))
            .map((name) => path.join(userSkillsDirectory, name))
            .filter((filePath) => {
                if (!isSymlink(filePath)) return false;
                const targetParent = path.dirname(path.resolve(path.dirname(filePath), readlinkSync(filePath)));
                return targetParent === canonicalParent || targetParent === curatedParent;
            });
    });
}

/**
Whether the runtime has this skill installed from this canonical source, and
when that install was written; null when it is not installed from it.

A skill is not projected into the runtime the way a command is: the
installer links the canonical source into the user's skill directories, so
the runtime reads the canonical source itself rather than a copy of it.

For a user-level skill, the Control API reports it installed only when every
directory returned by `userSkillDirectories()` has a matching canonical link.
A partial install cannot hide a missing client projection. A
repository-scoped skill is observed from RuleSync's generated copy in the
repository's own `.agents/skills` when that copy carries the canonical body.

The layout of the skills directories is this module's to answer, so the
Control API asks it rather than repeating the paths.
*/
export function installedSkillMatch(arguments_: {
    readonly repositoryRoot: string;
    readonly home: string;
    readonly name: string;
}): { readonly writtenAt: string } | null {
    const skillsRoot = path.join(arguments_.repositoryRoot, ".rulesync", "skills");
    const canonical = resolveUserLevelSkillSource(skillsRoot, arguments_.name);
    const isUserLevel = userLevelSkills(skillsRoot).includes(arguments_.name);
    const userLinks = userSkillDirectories(arguments_.home).map((directory) => path.join(directory, arguments_.name));
    // The install's write time is when the links or generated copy were laid
    // down: the first matching link's own time, not its target's.
    if (isUserLevel) {
        if (userLinks.some((link) => !doesSkillLinkMatch(canonical, link))) return null;
        return writtenAt(() => lstatSync(userLinks[0]!).mtime);
    }
    const copy = path.join(arguments_.repositoryRoot, ".agents", "skills", arguments_.name);
    if (doesSkillBodyMatch(canonical, copy)) return writtenAt(() => statSync(path.join(copy, "SKILL.md")).mtime);
    return null;
}

function writtenAt(read: () => Date): { readonly writtenAt: string } | null {
    try {
        return { writtenAt: read().toISOString() };
    } catch {
        return null;
    }
}

function skillBody(directory: string): string | null {
    try {
        const frontmatter = parseRuleSyncFrontmatter(readFileSync(path.join(directory, "SKILL.md"), "utf8"));
        return frontmatter.kind === "valid" ? frontmatter.body.trim() : null;
    } catch {
        return null;
    }
}

function doesSkillBodyMatch(canonical: string, projected: string): boolean {
    const body = skillBody(canonical);
    return body !== null && body === skillBody(projected);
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
at user level by `writeCodexUserHooks`; `rulesync.jsonc` therefore gives the
`codexcli` target no `hooks` feature, and the repository projection covers
every other configured target.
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
    // Verification must neither materialize sources nor publish an install receipt.
    if (options.check === true) {
        runRulesyncGenerate(repositoryRoot, { configPath, check: true, silent: true });
        return;
    }
    // Independently qualify the frozen inputs before trusting a prior generation.
    runRulesyncInstallFrozen(repositoryRoot);
    const isForceRulesync = process.env.AUTODEV_FORCE_RULESYNC === "1";
    if (!isForceRulesync) {
        const cache = readRepositoryInstallCache(repositoryRoot);
        const generateFingerprint = cache.rulesyncGenerate;
        if (generateFingerprint !== undefined && generateFingerprint === computeRepositoryRulesyncFingerprint(repositoryRoot)) {
            return;
        }
    }
    runRulesyncGenerate(repositoryRoot, { configPath, silent: true });
    const postFingerprint = computeRepositoryRulesyncFingerprint(repositoryRoot);
    const latestCache = readRepositoryInstallCache(repositoryRoot);
    writeRepositoryInstallCache(repositoryRoot, {
        ...latestCache,
        rulesyncGenerate: postFingerprint
    });
}

export function materializeCurrentHookProjections(options: { readonly repositoryRoot: string; readonly codexHome: string }): void {
    generateRepositoryRulesync(options.repositoryRoot);
    generateRepositoryRulesync(options.repositoryRoot, {
        check: true
    });
    writeCodexUserHooks(options.repositoryRoot, options.codexHome);
    syncHookTrust(path.join(options.codexHome, CONFIG_TOML_FILE), options.codexHome, options.repositoryRoot);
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
                throw new Error(`rulesync did not generate $CODEX_HOME/prompts under $HOME=${projectedHome}`, { cause: error });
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

function composeAndLinkConfigs(options: MaterializeOptions, source: FileTarget): void {
    if (isSymlink(path.join(options.codexHome, "config.toml")))
        throw new Error(`refusing-symlinked-user-config ${path.join(options.codexHome, "config.toml")}`);
    linkRuntimeSource(source("config/providers.jsonc"), path.join(options.codexHome, "providers.jsonc"));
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
the selected installed configuration root. Both Runtime homes render from the
same canonical role declarations rather than copying a possibly stale checkout
projection. Idempotent: same inputs produce the same output.
*/
function renderAndMaterializeContract(repositoryRoot: string, target: FileTarget): void {
    writeExecutionContractToFile({
        subagentsDirectory: path.join(repositoryRoot, SUBAGENTS_SOURCE),
        rootConfigPath: path.join(repositoryRoot, ".rulesync", "mcp.jsonc"),
        contractPath: path.join(repositoryRoot, "config/execution-contract.json"),
        outputPath: target("config/execution-contract.json")
    });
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

export function materializeInstallation(options: MaterializeOptions): void {
    const hooks = path.join(options.codexHome, "hooks"),
        rules = path.join(options.codexHome, "rules"),
        prompts = path.join(options.codexHome, "prompts"),
        userSkills = userSkillDirectories(options.home),
        skillsRoot = path.join(options.repositoryRoot, ".rulesync", "skills");
    const launchd = new LaunchdClient();
    bootoutObsoleteLaunchLabels(launchd);
    removeObsoleteRuntimeArtifacts(options.codexHome, options.home, hooks);
    removeCheckoutNodeModulesLink(options.codexHome);
    const source: FileTarget = (filePath) => path.join(options.repositoryRoot, filePath);
    const target: FileTarget = (filePath) => runtimeTarget(filePath, options.codexHome, hooks);
    materializeRuntimeTree(options.repositoryRoot, options.codexHome, source, target);
    materializeScripts(hooks, source);
    materializeCodexRulesAndMcp({
        repositoryRoot: options.repositoryRoot,
        codexHome: options.codexHome,
        rulesDirectory: rules,
        codexMcpSource: options.codexMcpSource
    });
    generateRepositoryRulesync(options.repositoryRoot);
    replaceSkillSymlinks(options.codexHome, skillsRoot, userSkills);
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
    ensureBootstrapScript(options);
    composeAndLinkConfigs(options, source);
    ensureCodexAppMcpServerEnabled(options.codexHome);
    renderAndMaterializeContract(options.repositoryRoot, target);
    renderGlobalMcpIfNeeded(options);
    applyClaudeDesktopMcpIfInstalled({ home: options.home, repositoryRoot: options.repositoryRoot });
    applyAntigravityIfInstalled(options, skillsRoot);
    renderLaunchAgentsFor(
        {
            repositoryRoot: options.repositoryRoot,
            home: options.home,
            codexHome: options.codexHome
        },
        LAUNCH_LABELS
    );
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
        renderAndMaterializeContract(options.repositoryRoot, (filePath) => path.join(autodevHome, filePath));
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
    // The catalogue goes live at activation, beside the service restart
    // (`command-catalogue-install.ts`); an invalid one fails the install here.
    readCheckoutCommandCatalogue(options.repositoryRoot);
    // The MiniMax Code provider and the model-API providers MiniMax Code hosts
    // run against profiles in the AutoDev home, wherever that home is, so the
    // profiles are materialized either way. The operator's standalone profile
    // is enrolled from the same rendering.
    applyMcodeProfiles({
        repositoryRoot: options.repositoryRoot,
        autodevHome,
        home: options.home
    });
    applyClaudeCodeTelemetryIfInstalled(options, autodevHome);
    applyCopilotNativeSessionHooksIfInstalled(options, autodevHome);
    applyAntigravityNativeSessionHooksIfInstalled(options, autodevHome);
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
The installer's entrypoint: the environment names the installation to make.
*/
function materializeFromEnvironment(): void {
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

if (isEntryPoint(import.meta.url)) {
    materializeFromEnvironment();
}
