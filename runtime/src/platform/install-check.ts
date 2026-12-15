import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import {
    composeUserConfigToFile,
    isBridgeMcpCatalogueCurrent,
    renderBridgeMcpCatalogue,
    renderExecutionContract
} from "@simulatorlife/autodev-runtime/config";
import { listBundledPlugins } from "@simulatorlife/autodev-runtime/shared/bundled-plugins";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { isKeychainAvailable, readRuntimeSecret, resolveManagedSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { requireSupportedNodeRuntime } from "../config/node-runtime.ts";
import { requiredRemoteSecretNames } from "../config/render-chatgpt-supergateway.ts";
import { isRuntimeSourceGenerationNameMatchingTree, type RuntimeSourceTree } from "../shared/runtime-source-release.ts";
import { resolveRuntimeSourcePath } from "../shared/runtime-source-root.ts";
import { compareStrings } from "../shared/sorting.ts";
import { runCheckedCommandSync, runCommandSync } from "../shared/subprocess.ts";
import { createCodexMcpSource } from "./codex-mcp-source.ts";
import { createCodexPermissionsSource } from "./codex-permissions-source.ts";
import {
    check,
    checkAntigravityCli,
    checkClaudeCodeTelemetry,
    checkClaudeDesktopMcp,
    checkCommandCatalogueApproval,
    checkDependencies,
    checkManagedToolchain,
    checkMcodeProfile,
    type RunInstallPaths
} from "./install-check-tools.ts";
import { isHookTrustValid, renderCodexUserHooks, RULES } from "./install-codex-projections.ts";
import {
    generateRepositoryRulesync,
    HOOKS,
    installedGlobalMcpTargets,
    LAUNCH_LABELS,
    loadCodexCommands,
    MCP_LAUNCHERS,
    OBSOLETE_CLAUDE_SKILL_VIEWS,
    OBSOLETE_DASHBOARD,
    OBSOLETE_DIRS,
    OBSOLETE_HOOKS,
    OBSOLETE_LAUNCH,
    OBSOLETE_PATHS,
    runtimeModules,
    runtimeSourceTree,
    staleUserSkillLinks
} from "./install-materializer.ts";
import {
    checkRequiredKeychainSecrets,
    findPlaintextKeychainSecrets,
    ingressControlTokenFile,
    ingressGenerationsStateFile,
    ingressSocketDirectory,
    readIngressControlSecret,
    REQUIRED_INSTALL_KEYCHAIN_SECRETS
} from "./install-state.ts";
import { doesLaunchAgentMatch, resolveLaunchAgentValues } from "./macos/launchagent.ts";
import { unavailableServers } from "./mcp-gateway-policy-review.ts";
import { doesRuntimeFileMatch, doesRuntimeLinkMatch, doesSkillLinkMatch, runRulesyncGenerate, runtimeTarget } from "./runtime-files.ts";
import { stalePaths } from "./runtime-reconciliation.ts";
import { currentRuntimeSourceGeneration, RUNTIME_SOURCE_LINK } from "./runtime-source-generation.ts";
import { renderUserInstructions, userInstructionTarget } from "./user-instructions.ts";
import { resolveUserLevelSkillSource, userLevelSkills } from "./user-level-skills.ts";

export interface InstallCheckOptions {
    readonly repositoryRoot?: string;
    readonly home?: string;
    readonly codexHome?: string;
    readonly materializeOnly?: boolean;
}

const LINE_SPLIT_PATTERN = /\r?\n/u;
const MD_EXTENSION_PATTERN = /\.md$/u;
const USER_CONFIG_FILE = "config.toml";
const ENV_ASSIGNMENT_PATTERN = /^([A-Z0-9_]+)=([^\n]*)$/u;
const GENERATED_SECRET_PATTERN = /^[0-9a-f]{64}$/u;

function arePrivateOpenlitSecretsReady(codexHome: string): boolean {
    const secretPath = path.join(codexHome, "openlit-secrets.env");
    const producerKeyPath = path.join(codexHome, "openlit-otlp-api-key");
    try {
        if (
            lstatSync(secretPath).isSymbolicLink() ||
            lstatSync(producerKeyPath).isSymbolicLink() ||
            (statSync(secretPath).mode & 0o077) !== 0 ||
            (statSync(producerKeyPath).mode & 0o077) !== 0
        )
            return false;
        const values = new Map<string, string>();
        for (const line of readFileSync(secretPath, "utf8").split(LINE_SPLIT_PATTERN)) {
            const match = ENV_ASSIGNMENT_PATTERN.exec(line);
            if (match) values.set(match[1]!, match[2]!);
        }
        const database = values.get("OPENLIT_DB_PASSWORD") ?? "";
        const control = values.get("AUTODEV_CONTROL_API_TOKEN") ?? "";
        const otlp = values.get("OPENLIT_OTLP_API_KEY") ?? "";
        return (
            GENERATED_SECRET_PATTERN.test(database) &&
            GENERATED_SECRET_PATTERN.test(control) &&
            GENERATED_SECRET_PATTERN.test(otlp) &&
            readFileSync(producerKeyPath, "utf8").trim() === otlp
        );
    } catch {
        return false;
    }
}

function sourceRoot(options: InstallCheckOptions): string {
    return path.resolve(options.repositoryRoot ?? process.env.AUTODEV_REPO_ROOT ?? resolveRuntimeSourceRoot(import.meta.dirname));
}
function isLstatSafe(filePath: string): boolean {
    try {
        lstatSync(filePath);
        return true;
    } catch {
        return false;
    }
}

const trackedFilesCache = new Map<string, ReadonlySet<string>>();

function isTracked(repositoryRoot: string, filePath: string): boolean {
    let files = trackedFilesCache.get(repositoryRoot);
    if (files === undefined) {
        const result = runCommandSync("git", ["-C", repositoryRoot, "ls-files"]);
        if (result.status !== 0) return false;
        files = new Set(result.stdout.split(LINE_SPLIT_PATTERN).filter(Boolean));
        trackedFilesCache.set(repositoryRoot, files);
    }
    const relative = filePath.startsWith(`${repositoryRoot}/`) ? filePath.slice(repositoryRoot.length + 1) : filePath;
    if (files.has(relative)) return true;
    const prefix = `${relative}/`;
    for (const file of files) {
        if (file.startsWith(prefix)) return true;
    }
    return false;
}
function staleCheck(options: { repositoryRoot: string; home: string; codexHome: string }, failures: { value: number }): void {
    const hooks = path.join(options.codexHome, "hooks");
    const paths = [
        ...OBSOLETE_LAUNCH.map((label) => path.join(options.home, "Library", "LaunchAgents", `${label}.plist`)),
        path.join(options.home, "Library", "LaunchAgents", "com.codex.antigravity-litellm.plist"),
        ...OBSOLETE_PATHS.map((filePath) => path.join(options.home, filePath)),
        path.join(hooks, "codex", "lib", "codex-spawn-tools.mjs"),
        path.join(hooks, "codex", "lib", "spawn-shim-mcp.mjs"),
        path.join(hooks, OBSOLETE_DASHBOARD),
        ...OBSOLETE_HOOKS.map((name) => path.join(hooks, name)),
        ...OBSOLETE_DIRS.map((name) => path.join(hooks, name)),
        path.join(options.codexHome, OBSOLETE_CLAUDE_SKILL_VIEWS)
    ];
    for (const filePath of stalePaths(paths)) {
        writeLine(`obsolete-runtime-path ${filePath}`);
        failures.value = 1;
    }
}
function checkSecrets(options: { codexHome: string }, failures: { value: number }): void {
    const environmentFile = process.env.CODEX_ENV_FILE?.trim() || path.join(options.codexHome, ".env");
    if (!isKeychainAvailable(process.env)) {
        return;
    }

    for (const secretName of checkRequiredKeychainSecrets(REQUIRED_INSTALL_KEYCHAIN_SECRETS, process.env)) {
        writeLine(`missing-keychain-secret ${secretName} in macOS Keychain`);
        failures.value = 1;
    }
    for (const secretName of findPlaintextKeychainSecrets(environmentFile)) {
        writeLine(
            `stale-plaintext-secret ${secretName} in ${environmentFile} (store in macOS Keychain and remove plaintext entry from ${environmentFile})`
        );
        failures.value = 1;
    }
}

/**
The declared remote backends the gateway cannot authenticate.

The gateway owns the remote backends and resolves their credentials in its
own environment, so a declared backend whose credential is not configured is
left out of the catalogue rather than offered and failing at call time. The
operator is told here which server that is and which credential it needs,
because a server that silently does not appear is indistinguishable from one
that was never declared. This is reported, not failed: a missing credential
is an operator input, not a broken installation.
*/
export function checkRemoteBackendCredentials(repositoryRoot: string, environment: NodeJS.ProcessEnv = process.env): void {
    const source = path.join(repositoryRoot, ".rulesync", "mcp.jsonc");
    if (!existsSync(source)) return;
    let catalogue: Record<string, Record<string, unknown>>;
    try {
        catalogue = JSON.parse(renderBridgeMcpCatalogue(source)) as Record<string, Record<string, unknown>>;
    } catch {
        // The catalogue's own validation belongs to the render step, which
        // reports the reason; the check does not repeat it.
        return;
    }
    const unavailable = unavailableServers({
        catalogue,
        // The declaration names every backend it publishes; the roles that
        // hold them are the gateway's concern, not the installer's.
        roleAllowedServers: new Set(Object.keys(catalogue)),
        requiredSecretNames: (server: string, descriptor: Record<string, unknown>) =>
            descriptor.url === undefined ? [] : requiredRemoteSecretNames(descriptor),
        hasSecret: (name: string) => Boolean(resolveManagedSecret(name, environment) ?? readRuntimeSecret(name, environment))
    });
    for (const [server, names] of unavailable) {
        writeLine(`unavailable-mcp-backend ${server} needs ${names.join(", ")}`);
    }
}

function resolveRunInstallPaths(overrides: InstallCheckOptions): RunInstallPaths {
    const repositoryRoot = sourceRoot(overrides);
    const home = overrides.home ?? (process.env.HOME?.trim() || homedir());
    const codexHome = overrides.codexHome ?? (process.env.CODEX_HOME?.trim() || path.join(home, ".codex"));
    return {
        repositoryRoot,
        home,
        codexHome,
        hooks: path.join(codexHome, "hooks"),
        userSkills: path.join(home, ".agents", "skills"),
        rules: path.join(codexHome, "rules"),
        prompts: path.join(codexHome, "prompts")
    };
}

function checkRulesAndSkills(
    paths: RunInstallPaths,
    permissionsProjection: ReturnType<typeof createCodexPermissionsSource>,
    failures: { value: number }
): void {
    for (const name of RULES)
        check(`rule file ${name}`, doesRuntimeFileMatch(permissionsProjection.rulesSource, path.join(paths.rules, name)), failures);
    const skillsRoot = path.join(paths.repositoryRoot, ".rulesync/skills");
    const userLevel = userLevelSkills(skillsRoot);
    for (const name of userLevel)
        check(
            `skill link ${path.join(paths.userSkills, name)}`,
            doesSkillLinkMatch(resolveUserLevelSkillSource(skillsRoot, name), path.join(paths.userSkills, name)),
            failures
        );
    for (const stale of staleUserSkillLinks(skillsRoot, paths.userSkills, userLevel)) check(`no stale skill link ${stale}`, false, failures);
}

/**
Verify that the installed Runtime source generation names the content
tree this checkout expects, and that its package manifest and `node_modules`
link inside the generation match.
*/
export function checkRuntimeSourceGeneration(
    codexHome: string,
    tree: RuntimeSourceTree
): {
    readonly generation: boolean;
    readonly manifest: boolean;
    readonly nodeModules: boolean;
} {
    const generation = currentRuntimeSourceGeneration(codexHome);
    const isGeneration = generation !== null && isRuntimeSourceGenerationNameMatchingTree(generation, tree);
    const manifestPath = path.join(codexHome, RUNTIME_SOURCE_LINK, "package.json");
    const expectedManifest = tree.files.get("package.json");
    let isManifest = false;
    if (expectedManifest !== undefined) {
        try {
            const stat = lstatSync(manifestPath);
            isManifest = stat.isFile() && !stat.isSymbolicLink() && readFileSync(manifestPath).equals(Buffer.from(expectedManifest));
        } catch {
            isManifest = false;
        }
    }
    const nodeModules =
        doesRuntimeLinkMatch(tree.nodeModules, path.join(codexHome, RUNTIME_SOURCE_LINK, "node_modules")) && existsSync(tree.nodeModules);
    return { generation: isGeneration, manifest: isManifest, nodeModules };
}

function checkRuntimeAndOt(paths: RunInstallPaths, failures: { value: number }): void {
    // The installed tree is the generation this checkout's sources and package
    // manifest name; anything else is an install that did not finish or a tree
    // edited in place.
    const sourceGeneration = checkRuntimeSourceGeneration(paths.codexHome, runtimeSourceTree(paths.repositoryRoot, paths.codexHome));
    check(`runtime source generation ${RUNTIME_SOURCE_LINK}`, sourceGeneration.generation, failures);
    check(`runtime ${RUNTIME_SOURCE_LINK}/package.json`, sourceGeneration.manifest, failures);
    for (const filePath of runtimeModules(paths.repositoryRoot)) {
        check(
            `runtime ${filePath}`,
            doesRuntimeFileMatch(path.join(paths.repositoryRoot, filePath), runtimeTarget(filePath, paths.codexHome, paths.hooks)),
            failures
        );
        if (!filePath.startsWith("node_modules/")) {
            check(`tracked source ${filePath}`, isTracked(paths.repositoryRoot, path.join(paths.repositoryRoot, filePath)), failures);
        }
    }
    check(`runtime ${RUNTIME_SOURCE_LINK}/node_modules is the protected dependency closure`, sourceGeneration.nodeModules, failures);
    check("no checkout node_modules link under the Runtime home", !isSymlinkPath(path.join(paths.codexHome, "node_modules")), failures);
    checkRouterGenerations(paths, failures);
}

function checkRouterGenerations(paths: RunInstallPaths, failures: { value: number }): void {
    const socketDirectory = ingressSocketDirectory(paths.codexHome);
    if (existsSync(socketDirectory)) {
        const stats = lstatSync(socketDirectory);
        const isPrivateDirectory = stats.isDirectory() && (stats.mode & 0o077) === 0 && (!process.getuid || stats.uid === process.getuid());
        check(`router ingress socket directory ${socketDirectory} is mode 0700`, isPrivateDirectory, failures);
        const tokenFile = ingressControlTokenFile(paths.codexHome);
        if (existsSync(tokenFile)) {
            const tokenStats = lstatSync(tokenFile);
            const isPrivateFile = tokenStats.isFile() && (tokenStats.mode & 0o077) === 0 && readIngressControlSecret(paths.codexHome) !== null;
            check("router ingress control secret is mode 0600 and valid", isPrivateFile, failures);
        }
    }

    let currentGeneration: string | null;
    try {
        currentGeneration = path.basename(readlinkSync(path.join(paths.codexHome, RUNTIME_SOURCE_LINK)));
    } catch {
        currentGeneration = null;
    }

    let active: string | null = null;
    let retiring = "none";
    let rollback = "none";
    const stateFile = ingressGenerationsStateFile(paths.codexHome);
    if (isLstatSafe(stateFile)) {
        try {
            const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
                activeGenerationId?: unknown;
                rollback?: { id?: unknown } | null;
                retiringGenerationIds?: unknown;
            };
            if (typeof state.activeGenerationId === "string") {
                active = state.activeGenerationId;
            }
            if (typeof state.rollback?.id === "string") {
                rollback = state.rollback.id;
            }
            if (Array.isArray(state.retiringGenerationIds) && state.retiringGenerationIds.length > 0) {
                retiring = state.retiringGenerationIds.join(",");
            }
        } catch {
            /*
      ignore unreadable state snapshot in read-only check
      */
        }
    }

    const retained = readdirSync(paths.codexHome)
        .filter((name) => name.startsWith(".src-") && !name.includes(".tmp-"))
        .sort(compareStrings);
    writeErrorLine(
        `info router generations: published=${currentGeneration ?? "none"} active=${active ?? "none"} retiring=${retiring} rollback=${rollback} retained=[${retained.join(",")}]`
    );
}

function projectedCommandFiles(projectedDirectory: string, isEmptyCatalogAllowed: boolean): string[] {
    try {
        return readdirSync(projectedDirectory)
            .filter((entry) => entry.endsWith(".md"))
            .sort(compareStrings);
    } catch (error) {
        if (isEmptyCatalogAllowed && (error as NodeJS.ErrnoException).code === "ENOENT") {
            return [];
        }
        throw error;
    }
}

function doesInstalledPromptMatch(installedPath: string, projectedPath: string): boolean {
    try {
        const stat = lstatSync(installedPath);
        return stat.isFile() && !stat.isSymbolicLink() && readFileSync(installedPath).equals(readFileSync(projectedPath));
    } catch {
        return false;
    }
}

function checkStaleCommandPrompts(promptsDirectory: string, catalog: ReadonlySet<string>, failures: { value: number }): void {
    if (!existsSync(promptsDirectory)) return;
    for (const entry of readdirSync(promptsDirectory)) {
        if (!entry.endsWith(".md")) continue;
        const name = entry.replace(MD_EXTENSION_PATTERN, "");
        if (catalog.has(name)) continue;
        writeLine(`obsolete-runtime-path ${path.join(promptsDirectory, entry)}`);
        failures.value = 1;
    }
}

function checkCommands(paths: RunInstallPaths, failures: { value: number }): void {
    const rendered = mkdtempSync(path.join(tmpdir(), "autodev-check-prompts-"));
    try {
        const commands = loadCodexCommands(paths.repositoryRoot);
        const catalog = new Set(commands.map((command) => command.name));
        runRulesyncGenerate(
            paths.repositoryRoot,
            {
                global: true,
                inputRoots: [path.join(paths.repositoryRoot, ".rulesync")],
                targets: ["codexcli"],
                features: ["commands"],
                silent: true
            },
            rendered
        );
        const projectedDirectory = path.join(rendered, ".codex", "prompts");
        const projectedFiles = projectedCommandFiles(projectedDirectory, commands.length === 0);
        for (const command of commands) {
            const name = command.name;
            check(
                `prompt ${name}`,
                doesInstalledPromptMatch(path.join(paths.prompts, `${name}.md`), path.join(projectedDirectory, `${name}.md`)),
                failures
            );
        }
        const extraProjected = projectedFiles.map((entry) => entry.replace(MD_EXTENSION_PATTERN, "")).find((name) => !catalog.has(name));
        if (extraProjected !== undefined) {
            writeLine(`missing-or-drifted rulesync produced prompt "${extraProjected}" without a canonical Codex target`);
            failures.value = 1;
        }
        checkStaleCommandPrompts(paths.prompts, catalog, failures);
    } catch (error) {
        writeLine(`missing-or-drifted commands check failed: ${errorMessage(error)}`);
        failures.value = 1;
    } finally {
        rmSync(rendered, { recursive: true, force: true });
    }
}

function isSymlinkPath(filePath: string): boolean {
    try {
        return lstatSync(filePath).isSymbolicLink();
    } catch {
        return false;
    }
}

function checkScripts(paths: RunInstallPaths, failures: { value: number }): void {
    for (const name of MCP_LAUNCHERS)
        check(
            `MCP launcher ${name}`,
            doesRuntimeFileMatch(path.join(paths.repositoryRoot, `scripts/${name}`), path.join(paths.hooks, name)),
            failures
        );
    for (const name of HOOKS)
        check(`hook ${name}`, doesRuntimeFileMatch(path.join(paths.repositoryRoot, `scripts/${name}`), path.join(paths.hooks, name)), failures);
}

function checkProfiles(paths: RunInstallPaths, failures: { value: number }): void {
    check(
        "provider registry",
        doesRuntimeLinkMatch(path.join(paths.repositoryRoot, "config/providers.jsonc"), path.join(paths.codexHome, "providers.jsonc")),
        failures
    );
    check("Codex hooks.json (user level only)", areCodexUserHooksCurrent(paths), failures);
    for (const [relative, content] of renderUserInstructions(paths.repositoryRoot)) {
        const installed = userInstructionTarget(relative, paths.home, paths.codexHome);
        check(`user-level agent instructions ${installed}`, isRegularFileWithContent(installed, content), failures);
    }
}

function checkPortableConfig(paths: RunInstallPaths, failures: { value: number }): void {
    check("hook trust state", isHookTrustValid(path.join(paths.codexHome, USER_CONFIG_FILE), paths.codexHome, paths.repositoryRoot), failures);
}

function checkUserConfigAndContract(
    paths: RunInstallPaths,
    projection: ReturnType<typeof createCodexMcpSource>,
    permissionsProjection: ReturnType<typeof createCodexPermissionsSource>,
    failures: { value: number }
): void {
    const userConfigResult = composeUserConfigToFile(
        path.join(paths.repositoryRoot, "config/config.autodev.toml"),
        projection.source,
        path.join(paths.repositoryRoot, SUBAGENTS_SOURCE, "orchestrator.md"),
        path.join(paths.codexHome, USER_CONFIG_FILE),
        path.join(paths.codexHome, USER_CONFIG_FILE),
        true,
        {
            bundledPlugins: listBundledPlugins(paths.codexHome),
            permissionsSource: permissionsProjection.configSource
        }
    );
    check("user config", userConfigResult.status === "matches" || userConfigResult.status === "would-create", failures);
    const canonicalMcpSource = path.join(paths.repositoryRoot, ".rulesync", "mcp.jsonc");
    const expectedContract = `${JSON.stringify(renderExecutionContract(path.join(paths.repositoryRoot, SUBAGENTS_SOURCE), canonicalMcpSource, path.join(paths.repositoryRoot, "config/execution-contract.json")), null, 2)}\n`;
    check(
        "execution contract",
        existsSync(path.join(paths.repositoryRoot, "config/execution-contract.json")) &&
            readFileSync(path.join(paths.repositoryRoot, "config/execution-contract.json"), "utf8") === expectedContract,
        failures
    );
    // The installed contract is the copy the running product reads, and the
    // role sandbox hook enforces a role's tier from it. A contract left behind
    // by an older install does not carry the declared sandbox at all, so the
    // hook would have nothing to enforce and the tier would be quietly absent.
    check(
        "installed execution contract",
        existsSync(path.join(paths.codexHome, "config", "execution-contract.json")) &&
            readFileSync(path.join(paths.codexHome, "config", "execution-contract.json"), "utf8") === expectedContract,
        failures
    );
    check(
        "bridge MCP catalogue",
        isBridgeMcpCatalogueCurrent(canonicalMcpSource, path.join(paths.codexHome, "provider-runtime", "mcp-servers.json")),
        failures
    );
}

/**
Codex loads `$CODEX_HOME/hooks.json` and the project's `.codex/hooks.json`;
the user-level file must match a fresh render and the repository must not
carry a second copy that would run every hook twice.
*/
function isRegularFileWithContent(filePath: string, content: string): boolean {
    try {
        return lstatSync(filePath).isFile() && readFileSync(filePath, "utf8") === content;
    } catch {
        return false;
    }
}

function areCodexUserHooksCurrent(paths: RunInstallPaths): boolean {
    const installed = path.join(paths.codexHome, "hooks.json");
    try {
        return (
            lstatSync(installed).isFile() &&
            readFileSync(installed, "utf8") === renderCodexUserHooks(paths.repositoryRoot) &&
            !existsSync(path.join(paths.repositoryRoot, ".codex/hooks.json"))
        );
    } catch {
        return false;
    }
}

function checkRulesync(paths: RunInstallPaths, failures: { value: number }): void {
    try {
        generateRepositoryRulesync(paths.repositoryRoot, { check: true });
        writeLine(`ok repository outputs generated by ${paths.repositoryRoot}/rulesync.jsonc`);
    } catch {
        writeLine(`missing-or-drifted repository outputs generated by ${paths.repositoryRoot}/rulesync.jsonc`);
        failures.value = 1;
    }
    const userTargetList = installedGlobalMcpTargets();
    if (userTargetList.length === 0) return;
    const userTargets = userTargetList.join(",");
    try {
        runRulesyncGenerate(
            paths.repositoryRoot,
            {
                global: true,
                inputRoots: [path.join(paths.repositoryRoot, ".rulesync")],
                targets: userTargetList,
                features: ["mcp"],
                check: true,
                silent: true
            },
            paths.home
        );
        writeLine(`ok user-level MCP (${userTargets}) generated from ${paths.repositoryRoot}/.rulesync/mcp.jsonc`);
    } catch {
        writeLine(`missing-or-drifted user-level MCP (${userTargets})`);
        failures.value = 1;
    }
}

function checkOtelIngress(paths: RunInstallPaths, failures: { value: number }): void {
    check("private OpenLIT secret and receiver key files", arePrivateOpenlitSecretsReady(paths.codexHome), failures);
    const configPath = path.join(paths.codexHome, USER_CONFIG_FILE);
    const config = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    check(
        "OpenLIT receiver URL configuration",
        ["/v1/logs", "/v1/traces", "/v1/metrics"].every((signal) => config.includes(`127.0.0.1:4318${signal}`)) && !config.includes("Authorization"),
        failures
    );
}

function checkObsoleteSkillPaths(paths: RunInstallPaths, failures: { value: number }): void {
    const skills = userLevelSkills(path.join(paths.repositoryRoot, ".rulesync/skills"));
    for (const skill of skills) {
        for (const legacy of ["skills", "agents/skills"]) {
            const filePath = path.join(paths.codexHome, legacy, skill);
            check(`obsolete skill path ${filePath}`, !isLstatSafe(filePath), failures);
        }
    }
}

/**
The AutoDev-managed MiniMax Code profile has to hold the artifacts
MiniMax Code discovers natively, generated from the canonical RuleSync
sources. A profile that drifted from the canonical sources is a provider
running stale instructions, hooks or permissions.
*/

function checkGitExcludes(paths: RunInstallPaths, failures: { value: number }): void {
    try {
        const exclude = runCheckedCommandSync("git", [
            "-C",
            paths.repositoryRoot,
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "info/exclude"
        ]).trim();
        const content = readFileSync(exclude, "utf8");
        for (const entry of ["/.agents/skills/", "/.claude/settings.json", "/.github/hooks/", "/.agents/hooks.json"])
            check(`git exclude ${entry}`, content.split(LINE_SPLIT_PATTERN).includes(entry), failures);
    } catch {
        check("git excludes", false, failures);
    }
}

function checkGlobalExcludes(paths: RunInstallPaths, failures: { value: number }): void {
    try {
        const configured = runCommandSync("git", ["config", "--global", "--get", "core.excludesFile"], { stdio: ["ignore", "pipe", "ignore"] });
        let globalExcludes = configured.status === 0 ? configured.stdout.trim() : "";
        if (!globalExcludes) {
            globalExcludes = path.join(paths.home, ".gitignore_global");
        } else if (globalExcludes.startsWith("~")) {
            globalExcludes = path.join(paths.home, globalExcludes.slice(1));
        }
        if (isLstatSafe(globalExcludes)) {
            const content = readFileSync(globalExcludes, "utf8");
            const lines = new Set(content.split(LINE_SPLIT_PATTERN));
            const required = [".codegraphcontext/", ".repomix/", "repomix-output.*", "CGC_REPORT.md", ".cocoindex_code/", ".agent-cache/"];
            check(
                "global git excludes file",
                required.every((p) => lines.has(p)),
                failures
            );
        } else {
            check("global git excludes file", false, failures);
        }
    } catch {
        check("global git excludes file", false, failures);
    }

    try {
        const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(paths.home, ".config");
        const repomixConfig = path.join(xdgConfig, "repomix", "repomix.config.json");
        if (isLstatSafe(repomixConfig)) {
            const parsed = JSON.parse(readFileSync(repomixConfig, "utf8"));
            const ok =
                parsed?.ignore?.useGitignore === true &&
                Array.isArray(parsed?.ignore?.customPatterns) &&
                parsed.ignore.customPatterns.includes("**/.codegraphcontext/**") &&
                parsed.ignore.customPatterns.includes("**/CGC_REPORT.md");
            check("global Repomix configuration", ok, failures);
        } else {
            check("global Repomix configuration", false, failures);
        }
    } catch {
        check("global Repomix configuration", false, failures);
    }

    try {
        const codeGraphContextDirectory = path.join(paths.home, ".codegraphcontext");
        const cgcEnvironment = path.join(codeGraphContextDirectory, ".env");
        const cgcIgnore = path.join(codeGraphContextDirectory, ".cgcignore");
        const environmentOk = isLstatSafe(cgcEnvironment) && readFileSync(cgcEnvironment, "utf8").includes("repomix");
        const ignoreOk =
            isLstatSafe(cgcIgnore) &&
            readFileSync(cgcIgnore, "utf8").includes("repomix-output.*") &&
            readFileSync(cgcIgnore, "utf8").includes("CGC_REPORT.md");
        check("global CodeGraphContext configuration", environmentOk && ignoreOk, failures);
    } catch {
        check("global CodeGraphContext configuration", false, failures);
    }

    try {
        const bootstrapBin = path.join(paths.home, ".local", "bin", "autodev-bootstrap");
        check("autodev-bootstrap executable", isLstatSafe(bootstrapBin), failures);
    } catch {
        check("autodev-bootstrap executable", false, failures);
    }
}

function checkLaunchAgents(paths: RunInstallPaths, failures: { value: number }): void {
    const values = resolveLaunchAgentValues({
        repositoryRoot: paths.repositoryRoot,
        home: paths.home,
        codexHome: paths.codexHome
    });
    for (const label of LAUNCH_LABELS)
        check(
            `LaunchAgent ${label}`,
            doesLaunchAgentMatch(
                path.join(paths.repositoryRoot, `config/launchagents/${label}.plist`),
                path.join(paths.home, "Library/LaunchAgents", `${label}.plist`),
                values
            ),
            failures
        );
}

export function runInstallCheck(overrides: InstallCheckOptions = {}): number {
    trackedFilesCache.clear();
    const paths = resolveRunInstallPaths(overrides);
    requireSupportedNodeRuntime(paths.repositoryRoot);
    const failures = { value: 0 };
    const projection = createCodexMcpSource(paths.repositoryRoot);
    const permissionsProjection = createCodexPermissionsSource(paths.repositoryRoot);
    try {
        checkRulesAndSkills(paths, permissionsProjection, failures);
        checkRuntimeAndOt(paths, failures);
        checkCommands(paths, failures);
        checkScripts(paths, failures);
        checkProfiles(paths, failures);
        checkPortableConfig(paths, failures);
        checkUserConfigAndContract(paths, projection, permissionsProjection, failures);
        checkRulesync(paths, failures);
        checkOtelIngress(paths, failures);
        checkClaudeCodeTelemetry(paths, failures);
        checkClaudeDesktopMcp(paths, failures);
        checkObsoleteSkillPaths(paths, failures);
        checkAntigravityCli(paths, failures);
        checkMcodeProfile(paths, failures);
        checkCommandCatalogueApproval(paths, failures);
        checkGitExcludes(paths, failures);
        checkGlobalExcludes(paths, failures);
        checkDependencies(paths, failures);
        checkManagedToolchain(paths, failures);
        checkSecrets({ codexHome: paths.codexHome }, failures);
        checkRemoteBackendCredentials(paths.repositoryRoot);
        staleCheck(
            {
                repositoryRoot: paths.repositoryRoot,
                home: paths.home,
                codexHome: paths.codexHome
            },
            failures
        );
        checkLaunchAgents(paths, failures);
        for (const [name, module] of [
            ["MCP gateway readiness", "cli/mcp-gateway-service.ts"],
            ["configured ChatGPT tunnel readiness", "platform/chatgpt-tunnel-install.ts"]
        ] as const) {
            const result = runCommandSync(
                process.execPath,
                [resolveRuntimeSourcePath(paths.repositoryRoot, module), "check", paths.repositoryRoot, paths.home, paths.codexHome],
                { stdio: "ignore", timeoutMs: 30_000 }
            );
            check(name, result.status === 0, failures);
        }
        return failures.value;
    } finally {
        rmSync(permissionsProjection.root, { recursive: true, force: true });
        rmSync(projection.root, { recursive: true, force: true });
    }
}

function runEntryPoint(): void {
    try {
        process.exitCode = runInstallCheck();
    } catch (error) {
        writeErrorLine(`install-check: ${errorMessage(error)}`);
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) {
    runEntryPoint();
}
