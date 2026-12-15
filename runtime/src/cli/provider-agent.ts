import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
    chmodSync,
    closeSync,
    constants,
    copyFileSync,
    cpSync,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    statSync
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";
import type { RoleMcpGrant, RuleSyncSubagent } from "@simulatorlife/autodev-data/rulesync-subagents";
import { parseTomlFile, type TomlTable, type TomlValue } from "@simulatorlife/autodev-runtime/config";
import { linkCodexLogin } from "@simulatorlife/autodev-runtime/shared/codex-login";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { resolveCodexBinary } from "@simulatorlife/autodev-runtime/shared/executables";
import { declaredRoleNames, hasRoleContract, providerCapabilities, roleContract } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { gitCommitIdentityEnvironment } from "@simulatorlife/autodev-runtime/shared/git-commit-identity";
import { managedToolchainPath } from "@simulatorlife/autodev-runtime/shared/managed-toolchain";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { roleSubagent, roleSubagents } from "@simulatorlife/autodev-runtime/shared/role-subagents";
import { readRuntimeSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCommand } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { SharedRouterStateClient } from "../router/shared-state-ipc.ts";
import type { ExecutorLaunch } from "../shared/executor-launch.ts";
import { hasModeBits } from "../shared/posix-file-mode.ts";
import { ingressControlSocketPath, routerSharedStateSocketPath } from "../shared/router-ingress-client.ts";
import { compareStrings } from "../shared/sorting.ts";

const repositoryRoot = path.resolve(resolveRuntimeSourceRoot(import.meta.dirname));
const CODEX_CONFIG_FILE = "config.toml";
const CODEX_INSTRUCTIONS_FILE = "AGENTS.md";
const BROWSER_TESTER_ROLE = "browser-tester";
const PLAYTESTER_ROLE = "playtester";
const PLAYTEST_ANALYST_ROLE = "playtest-analyst";
const SUPPORTED_ROLES: ReadonlySet<string> = new Set(declaredRoleNames().filter((role) => roleContract(role).kind !== "orchestrator"));
const LINE_BREAK = /\r?\n/u;
const TOML_BARE_KEY_PATTERN = /^[A-Za-z0-9_-]+$/u;
export type ProviderAgentRole = string;

export interface ProviderAgentOptions {
    readonly role: ProviderAgentRole;
    readonly workspace: string;
    readonly prompt: string;
    readonly checkOnly: boolean;
    readonly repositoryRoot: string;
    readonly codexHome: string;
    readonly codexBinary: string;
}

export interface RoleExecutionSettings {
    readonly developerInstructions: string;
    readonly reasoningSummary: string;
    readonly readOnly: boolean;
}

interface SpecializedExecutionRecovery {
    readonly receiptPath: string;
    readonly provider: string;
    authorizeSupervisor(pid: number): Promise<void>;
}

export interface SpecializedRoleAllocation {
    readonly model: string;
    readonly reasoningEffort: string | null;
    readonly signal: AbortSignal;
    readonly recovery?: SpecializedExecutionRecovery;
    release(): Promise<void>;
}

export interface ProviderAgentDependencies {
    readonly allocate?: (role: string, codexHome: string) => Promise<SpecializedRoleAllocation>;
    readonly runCodex?: (
        binary: string,
        arguments_: string[],
        environment: NodeJS.ProcessEnv,
        isCheckOnly: boolean,
        signal?: AbortSignal,
        recovery?: SpecializedExecutionRecovery
    ) => number | Promise<number>;
}

function usage(): string {
    return `Usage: run-provider-agent.sh --role ROLE [options]

The role runs as an isolated \`codex exec\` on the Router's eligible Codex allocation,
with only the MCP servers its role declares.

Options:
  --role ROLE          Role label (default: default)
  --prompt TEXT        Prompt to send to the role
  --prompt-file FILE   Read the prompt from FILE; use - for stdin
  --cwd DIR            Run the role against DIR instead of AutoDev
  --check              Validate the role and the Codex launcher only`;
}

function isRole(value: string): value is ProviderAgentRole {
    return hasRoleContract(value) && SUPPORTED_ROLES.has(value);
}

export function readRoleExecutionSettings(role: string, root: string): RoleExecutionSettings {
    const subagent = roleSubagent(role, root);
    return {
        developerInstructions: subagent.prompt,
        reasoningSummary: subagent.reasoning?.summary ?? "",
        readOnly: subagent.readOnly
    };
}

function readPromptFile(file: string): string {
    return readFileSync(file === "-" ? 0 : file, "utf8");
}

interface AnalystCodexHomes {
    readonly home: string;
    readonly codexHome: string;
    readonly sourceHome: string;
    readonly sourceCodexHome: string;
}

function resolveAnalystCodexHomes(environment: NodeJS.ProcessEnv): AnalystCodexHomes {
    const requestedHome = environment.AUTODEV_PLAYTEST_ANALYST_HOME?.trim();
    const requestedCodexHome = environment.AUTODEV_PLAYTEST_ANALYST_CODEX_HOME?.trim();
    if (!requestedHome || !requestedCodexHome || !path.isAbsolute(requestedHome) || !path.isAbsolute(requestedCodexHome)) {
        throw new Error("Playtest analyst dispatch requires isolated absolute HOME and CODEX_HOME paths.");
    }
    if (!isPathWithin(requestedHome, requestedCodexHome)) {
        throw new Error("The playtest analyst CODEX_HOME must be inside its isolated HOME.");
    }
    const sourceHome = environment.AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME?.trim() || environment.HOME?.trim() || homedir();
    return {
        home: path.resolve(requestedHome),
        codexHome: path.resolve(requestedCodexHome),
        sourceHome,
        sourceCodexHome:
            environment.AUTODEV_PLAYTEST_ANALYST_SOURCE_CODEX_HOME?.trim() || environment.CODEX_HOME?.trim() || path.join(sourceHome, ".codex")
    };
}

function copyRegularFileIfPresent(source: string, destination: string, description: string): void {
    if (!existsSync(source)) {
        throw new Error(`${description} is unavailable.`);
    }
    const sourceStat = lstatSync(source);
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
        throw new Error(`${description} is not a regular file.`);
    }
    copyFileSync(source, destination);
}

function copyAnalystSkill(environment: NodeJS.ProcessEnv, homes: AnalystCodexHomes, trustedRepositoryRoot: string): void {
    const skillCandidates = [
        path.join(trustedRepositoryRoot, ".rulesync", "skills", "playtest-analysis"),
        path.join(homes.sourceCodexHome, "skills", "playtest-analysis")
    ];
    const skillSource = skillCandidates.find((candidate) => existsSync(candidate) && statSync(candidate).isDirectory());
    if (!skillSource) {
        throw new Error("The playtest-analysis skill is unavailable for analyst dispatch.");
    }
    const isolatedSkill = path.join(homes.codexHome, "skills", "playtest-analysis");
    mkdirSync(path.dirname(isolatedSkill), { recursive: true, mode: 0o700 });
    cpSync(skillSource, isolatedSkill, { recursive: true, dereference: true });
}

function prepareAnalystCodexHome(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    // The runtime source root and AutoDev's managed configuration live in
    // different trees once the Runtime is materialized into CODEX_HOME: the
    // Runtime runs from the installed copy, while the analysis skill is the
    // checkout's. Both are trusted, and the launcher's configuration root names
    // the second one.
    const trustedRepositoryRoot = resolveRuntimeSourceRoot(
        import.meta.dirname,
        environment.AUTODEV_CONFIGURATION_ROOT?.trim() || environment.AUTODEV_REPO_ROOT
    );
    const homes = resolveAnalystCodexHomes(environment);
    mkdirSync(homes.codexHome, { recursive: true, mode: 0o700 });
    chmodSync(homes.home, 0o700);
    chmodSync(homes.codexHome, 0o700);
    copyRegularFileIfPresent(
        path.join(homes.sourceCodexHome, CODEX_CONFIG_FILE),
        path.join(homes.codexHome, CODEX_CONFIG_FILE),
        "The source Codex configuration"
    );
    // The analyst's isolated home still receives the user-level agent baseline
    // every AutoDev agent reads.
    copyRegularFileIfPresent(
        path.join(homes.sourceCodexHome, CODEX_INSTRUCTIONS_FILE),
        path.join(homes.codexHome, CODEX_INSTRUCTIONS_FILE),
        "The user-level agent instructions"
    );
    linkCodexLogin(homes.sourceCodexHome, homes.codexHome);
    copyAnalystSkill(environment, homes, trustedRepositoryRoot);
    return {
        ...environment,
        HOME: homes.home,
        CODEX_HOME: homes.codexHome,
        AUTODEV_PLAYTEST_ANALYSIS_MODE: "1",
        AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME: homes.sourceHome,
        AUTODEV_PLAYTEST_ANALYST_SOURCE_CODEX_HOME: homes.sourceCodexHome
    };
}

/**
The provider agent options one argument contributes to.
*/
interface ProviderAgentArgumentState {
    role: string;
    workspace: string;
    prompt: string;
    promptFile: string;
    isCheckOnly: boolean;
}

/**
Apply one argument, returning the index the next argument starts at.
*/
function applyProviderAgentArgument(argument: string | undefined, argv: readonly string[], index: number, state: ProviderAgentArgumentState): number {
    if (argument === "--role") {
        state.role = argv[index + 1] ?? "";
        return index + 2;
    }
    if (argument === "--prompt") {
        state.prompt = argv[index + 1] ?? "";
        return index + 2;
    }
    if (argument === "--prompt-file") {
        state.promptFile = argv[index + 1] ?? "";
        return index + 2;
    }
    if (argument === "--cwd" || argument === "-C") {
        state.workspace = argv[index + 1] ?? "";
        return index + 2;
    }
    if (argument === "--check") {
        state.isCheckOnly = true;
        return index + 1;
    }
    if (argument === "--help" || argument === "-h") {
        throw new Error(usage());
    }
    if (argument === "--provider") {
        throw new Error("--provider is obsolete; select a capability role with --role instead.");
    }
    throw new Error(`Unknown option: ${argument ?? ""}\n${usage()}`);
}

export function parseProviderAgentArguments(argv: readonly string[], environment: NodeJS.ProcessEnv = process.env): ProviderAgentOptions {
    const state: ProviderAgentArgumentState = {
        role: "default",
        workspace: environment.AUTODEV_REPO_ROOT?.trim() || repositoryRoot,
        prompt: "",
        promptFile: "",
        isCheckOnly: false
    };
    let index = 0;
    while (index < argv.length) {
        index = applyProviderAgentArgument(argv[index], argv, index, state);
    }
    const { role, workspace, promptFile, isCheckOnly } = state;
    if (!isRole(role)) throw new Error(`Unsupported role: ${role}\n${usage()}`);
    if (!workspace || !existsSync(workspace)) throw new Error(`Workspace is not a directory: ${workspace}`);
    const prompt = promptFile ? readPromptFile(promptFile) : state.prompt;
    const normalizedWorkspace = path.resolve(workspace);
    const isAnalystDispatch = environment.AUTODEV_PLAYTEST_ANALYSIS_MODE === "1";
    const sourceHome = environment.AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME?.trim() || environment.HOME?.trim() || homedir();
    const home = isAnalystDispatch ? environment.AUTODEV_PLAYTEST_ANALYST_HOME?.trim() || "" : sourceHome;
    const codexHome = isAnalystDispatch
        ? environment.AUTODEV_PLAYTEST_ANALYST_CODEX_HOME?.trim() || ""
        : environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    if (isAnalystDispatch && (!path.isAbsolute(home) || !path.isAbsolute(codexHome))) {
        throw new Error("Playtest analyst dispatch requires isolated absolute HOME and CODEX_HOME paths.");
    }
    return {
        role,
        workspace: normalizedWorkspace,
        prompt,
        checkOnly: isCheckOnly,
        repositoryRoot: environment.AUTODEV_REPO_ROOT?.trim() || repositoryRoot,
        codexHome,
        codexBinary: resolveCodexBinary(environment)
    };
}

function loadEnvironmentFile(file: string, environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (!existsSync(file)) return environment;
    const result = { ...environment };
    for (const rawLine of readFileSync(file, "utf8").split(LINE_BREAK)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const assignment = line.startsWith("export ") ? line.slice(7) : line;
        const separator = assignment.indexOf("=");
        if (separator < 1) continue;
        const key = assignment.slice(0, separator).trim();
        let value = assignment.slice(separator + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
        if (result[key] === undefined || result[key] === "") {
            result[key] = value;
        }
    }
    return result;
}

function tomlRecord(value: TomlValue | undefined): Record<string, TomlValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
        ? (value as Record<string, TomlValue>)
        : {};
}

function stringArray(value: TomlValue | undefined): string[] {
    return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
}

/**
Codex lockdown every bounded role carries. A bounded role runs as one
`codex exec` with a single MCP server; Codex's strict-config command-line
overrides re-assert the role's declaration over whatever the operator's base
configuration enables.
*/
const BOUNDED_ROLE_LOCKDOWN = [
    "features.shell_tool=false",
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    "features.hooks=false",
    "features.memories=false",
    'web_search="disabled"',
    'shell_environment_policy.inherit="none"'
] as const;

function configKey(name: string): string {
    return TOML_BARE_KEY_PATTERN.test(name) ? name : JSON.stringify(name);
}

/**
The single MCP grant of a bounded role, refused unless the role's declaration
is bounded: read-only, without shell, hooks or web research, and with a tool
and environment allowlist for that server.
*/
function boundedRoleGrant(subagent: RuleSyncSubagent, server: string): Required<RoleMcpGrant> {
    const grant = subagent.mcp[server];
    if (
        !subagent.readOnly ||
        subagent.shell ||
        subagent.hooks ||
        subagent.webResearch !== undefined ||
        !grant?.tools?.length ||
        !grant.envVars?.length ||
        !grant.approval
    ) {
        throw new Error(
            `The ${subagent.name} role must be read-only, shell- and hook-disabled, without web research, and allowlist its ${server} tools and environment.`
        );
    }
    return { tools: grant.tools, envVars: grant.envVars, approval: grant.approval };
}

/**
Skill overrides for a bounded role: every skill any declared role or the base
configuration names is listed, enabled only when this role is granted it.
*/
function roleSkillsOverrides(subagent: RuleSyncSubagent, baseConfig: TomlTable, root: string): string[] {
    const arguments_: string[] = [];
    const policy = subagent.skillsPolicy;
    if (policy?.includeInstructions !== undefined) arguments_.push(`skills.include_instructions=${policy.includeInstructions}`);
    if (policy?.bundledEnabled !== undefined) arguments_.push(`skills.bundled.enabled=${policy.bundledEnabled}`);
    const baseSkills = tomlRecord(baseConfig.skills).config;
    const baseSkillNames = Array.isArray(baseSkills) ? baseSkills.map((entry) => tomlRecord(entry).name) : [];
    const names = new Set<string>([
        ...roleSubagents(root).flatMap((role) => role.skills),
        ...baseSkillNames.filter((name): name is string => typeof name === "string"),
        ...subagent.skills
    ]);
    const granted = new Set(subagent.skills);
    const entries = [...names].sort(compareStrings).map((name) => `{name=${JSON.stringify(name)},enabled=${String(granted.has(name))}}`);
    arguments_.push(`skills.config=[${entries.join(",")}]`);
    return arguments_;
}

/**
The lockdown, server, plugin and skill overrides shared by every bounded role:
every configured MCP server except the role's own is disabled, and so is every
configured plugin.
*/
function boundedRoleOverrides(subagent: RuleSyncSubagent, baseConfig: TomlTable, server: string, root: string): string[] {
    const arguments_: string[] = [...BOUNDED_ROLE_LOCKDOWN];
    const configuredServers = new Set([...Object.keys(tomlRecord(baseConfig.mcp_servers)), ...Object.keys(subagent.mcp)]);
    configuredServers.delete(server);
    for (const name of configuredServers) arguments_.push(`mcp_servers.${configKey(name)}.enabled=false`);
    const pluginNames = Object.keys(tomlRecord(baseConfig.plugins)).sort(compareStrings);
    for (const plugin of pluginNames) arguments_.push(`plugins.${configKey(plugin)}.enabled=false`);
    arguments_.push(...roleSkillsOverrides(subagent, baseConfig, root));
    return arguments_;
}

/**
Use the installed launcher that binds trusted Playtesting session context to
the MCP process. Allow the server time to load its Runtime and Data modules
before Codex expects its handshake.
*/
function playtestMcpLaunchOverrides(baseConfig: TomlTable): readonly string[] {
    const installed = tomlRecord(tomlRecord(baseConfig.mcp_servers).playtest);
    const command = typeof installed.command === "string" ? installed.command : "bash";
    const installedArguments = stringArray(installed.args);
    const launchArguments =
        installedArguments.length > 0 ? installedArguments : ["-lc", 'exec "${CODEX_HOME:-$HOME/.codex}/hooks/run-autodev-mcp.sh" playtest'];
    return [
        "mcp_servers.playtest.enabled=true",
        `mcp_servers.playtest.command=${JSON.stringify(command)}`,
        `mcp_servers.playtest.args=${JSON.stringify(launchArguments)}`,
        'mcp_servers.playtest.default_tools_approval_mode="approve"',
        "mcp_servers.playtest.startup_timeout_sec=60"
    ];
}

function analystCodexOverrides(options: ProviderAgentOptions, sourceCodexHome: string): readonly string[] {
    const subagent = roleSubagent(PLAYTEST_ANALYST_ROLE, options.repositoryRoot);
    const grant = boundedRoleGrant(subagent, "playtest");
    if (grant.tools.some((tool) => !tool.startsWith("playtest."))) {
        throw new Error("The playtest analyst role must allowlist only Playtesting tools.");
    }
    const baseConfig = parseTomlFile(path.join(sourceCodexHome, CODEX_CONFIG_FILE), "base Codex configuration", false);
    return [
        ...boundedRoleOverrides(subagent, baseConfig, "playtest", options.repositoryRoot),
        ...playtestMcpLaunchOverrides(baseConfig),
        `mcp_servers.playtest.enabled_tools=${JSON.stringify(grant.tools)}`,
        // Codex itself runs in the isolated home, but the trusted Playtesting MCP
        // must read the Runtime's real approval, artifact and OpenLIT stores, which
        // all root at the source CODEX_HOME. Bind it explicitly instead of letting
        // the isolated (and possibly symlinked, e.g. macOS /tmp) home pass through.
        `mcp_servers.playtest.env_vars=${JSON.stringify(grant.envVars.filter((name) => name !== "CODEX_HOME"))}`,
        `mcp_servers.playtest.env={CODEX_HOME=${JSON.stringify(sourceCodexHome)}}`
    ];
}

const PLAYTEST_ANALYST_ENVIRONMENT_KEYS = [
    "PATH",
    "CODEX_BIN",
    "AUTODEV_NODE_BIN",
    "NODE_OPTIONS",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "AUTODEV_REPO_ROOT",
    "CLICKHOUSE_URL",
    "OPENLIT_DB_USER",
    "OPENLIT_DB_NAME",
    "AUTODEV_PLAYTEST_WORKSPACE_ID",
    "AUTODEV_PLAYTEST_ROLE",
    "AUTODEV_PLAYTEST_ACTOR_ID",
    "AUTODEV_PLAYTEST_TASK_ID",
    "AUTODEV_PLAYTEST_RUN_ID",
    "AUTODEV_PLAYTEST_ANALYSIS_ID",
    "AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS",
    "AUTODEV_PLAYTEST_ANALYSIS_KIND",
    "AUTODEV_PLAYTEST_ANALYSIS_METRIC_AGGREGATION",
    "AUTODEV_PLAYTEST_REPOSITORY_ROOT"
] as const;

function analystCodexEnvironment(environment: NodeJS.ProcessEnv, options: ProviderAgentOptions): NodeJS.ProcessEnv {
    const sourceCodexHome =
        environment.AUTODEV_PLAYTEST_ANALYST_SOURCE_CODEX_HOME?.trim() ||
        environment.CODEX_HOME?.trim() ||
        path.join(environment.AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME?.trim() || environment.HOME?.trim() || homedir(), ".codex");
    const loaded = loadEnvironmentFile(environment.CODEX_ENV_FILE?.trim() || path.join(sourceCodexHome, ".env"), environment);
    const result: NodeJS.ProcessEnv = {};
    for (const key of PLAYTEST_ANALYST_ENVIRONMENT_KEYS) {
        const value = loaded[key];
        if (value !== undefined) result[key] = value;
    }
    result.HOME = environment.AUTODEV_PLAYTEST_ANALYST_HOME?.trim() || path.dirname(options.codexHome);
    result.CODEX_HOME = options.codexHome;
    // Workspace attribution needs an explicit project root. This role's working directory is the private empty workspace, not the game
    // checkout, so bind attribution to that same isolated directory.
    result.CODEX_PROJECT_ROOT = options.workspace;
    result.AUTODEV_REPO_ROOT = options.repositoryRoot;
    result.AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME = environment.AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME?.trim() || environment.HOME?.trim() || homedir();
    result.AUTODEV_PLAYTEST_ANALYST_SOURCE_CODEX_HOME = sourceCodexHome;
    return result;
}

function bindPlaytesterMcpContext(environment: NodeJS.ProcessEnv, options: ProviderAgentOptions): NodeJS.ProcessEnv {
    const existingRole = environment.AUTODEV_PLAYTEST_ROLE?.trim();
    const existingControlRole = environment.AUTODEV_PLAYTEST_CONTROL_API_ROLE?.trim();
    if ((existingRole && existingRole !== PLAYTESTER_ROLE) || (existingControlRole && existingControlRole !== PLAYTESTER_ROLE)) {
        throw new Error("Playtester MCP context is bound to another role.");
    }
    const required = [
        "AUTODEV_PLAYTEST_WORKSPACE_ID",
        "AUTODEV_PLAYTEST_ACTOR_ID",
        "AUTODEV_PLAYTEST_TASK_ID",
        "AUTODEV_PLAYTEST_RUN_ID",
        "AUTODEV_PLAYTEST_CONTROL_API_ACTOR"
    ] as const;
    const missing = required.filter((name) => !environment[name]?.trim());
    const secretFileEnvironment = { ...environment };
    delete secretFileEnvironment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
    const runnerToken = readRuntimeSecret("AUTODEV_PLAYTEST_CONTROL_API_TOKEN", secretFileEnvironment);
    if (
        !runnerToken ||
        missing.length > 0 ||
        (!environment.AUTODEV_CONTROL_API_BASE_URL?.trim() && !environment.AUTODEV_CONTROL_API_LISTEN_HOST?.trim())
    ) {
        throw new Error("Playtester dispatch requires trusted workspace/session context and the dedicated Control API runner credential.");
    }
    const boundEnvironment: NodeJS.ProcessEnv = {
        ...environment,
        AUTODEV_PLAYTEST_ROLE: PLAYTESTER_ROLE,
        AUTODEV_PLAYTEST_CONTROL_API_ROLE: PLAYTESTER_ROLE,
        CODEX_HOME: options.codexHome,
        AUTODEV_REPO_ROOT: options.repositoryRoot,
        AUTODEV_PLAYTEST_REPOSITORY_ROOT: environment.AUTODEV_PLAYTEST_REPOSITORY_ROOT?.trim() || options.workspace
    };
    // The MCP child reads the separate runner token from CODEX_HOME's protected
    // secret file. Do not put that credential into the model process environment.
    delete boundEnvironment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
    return boundEnvironment;
}

/**
The sanitized process environment for an isolated Browser Tester run.
*/
function browserTesterEnvironment(
    options: ProviderAgentOptions,
    providerEnvironment: NodeJS.ProcessEnv,
    executionEnvironment: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {};
    for (const name of BROWSER_TESTER_PROCESS_ENVIRONMENT_VARIABLES) {
        const value = providerEnvironment[name];
        if (value !== undefined) environment[name] = value;
    }
    environment.HOME = executionEnvironment.HOME?.trim() || homedir();
    environment.CODEX_HOME = options.codexHome;
    environment.AUTODEV_REPO_ROOT = options.repositoryRoot;
    environment.CODEX_PROJECT_ROOT = options.workspace;
    environment.AUTODEV_NODE_BIN = executionEnvironment.AUTODEV_NODE_BIN?.trim() || process.execPath;
    return environment;
}

function providerCodexEnvironment(
    options: ProviderAgentOptions,
    executionEnvironment: NodeJS.ProcessEnv,
    isAnalystDispatch: boolean
): NodeJS.ProcessEnv {
    const providerEnvironment = isAnalystDispatch
        ? analystCodexEnvironment(executionEnvironment, options)
        : {
              ...loadEnvironmentFile(executionEnvironment.CODEX_ENV_FILE?.trim() || path.join(options.codexHome, ".env"), executionEnvironment)
          };
    providerEnvironment.PATH = managedToolchainPath(providerEnvironment);
    // Control credentials and unrelated provider/tunnel
    // keys are never sent to the model process: roles run on Codex's own
    // account. Playtest MCP reads its dedicated runner token directly from the
    // protected secret file.
    delete providerEnvironment.AUTODEV_ROUTER_SHARED_STATE_SOCKET;
    delete providerEnvironment.AUTODEV_ROUTER_WORKER_GENERATION;
    delete providerEnvironment.AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET;
    delete providerEnvironment.AUTODEV_CONTROL_API_TOKEN;
    delete providerEnvironment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
    delete providerEnvironment.AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN;
    delete providerEnvironment.MINIMAX_API_KEY;
    delete providerEnvironment.AUTODEV_CHATGPT_TUNNEL_API_KEY;
    for (const key of Object.keys(providerEnvironment)) {
        if (key.startsWith("AUTODEV_MEMORY_")) {
            delete providerEnvironment[key];
        }
    }
    // The shared MCP gateway owns the remote servers' credentials. A model
    // process never holds them: it reaches every managed MCP server through
    // the gateway, which resolves its own credentials.
    delete providerEnvironment.CONTEXT7_API_KEY;
    delete providerEnvironment.GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY;
    if (options.role === BROWSER_TESTER_ROLE) {
        return browserTesterEnvironment(options, providerEnvironment, executionEnvironment);
    }
    if (options.role === PLAYTESTER_ROLE) {
        return bindPlaytesterMcpContext(providerEnvironment, options);
    }
    const gitIdentity = options.role === PLAYTEST_ANALYST_ROLE ? {} : gitCommitIdentityEnvironment({ role: options.role, provider: "codex" });
    return {
        ...providerEnvironment,
        ...gitIdentity
    };
}

const BROWSER_TESTER_PROCESS_ENVIRONMENT_VARIABLES = [
    "PATH",
    "HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_PROTOCOL",
    "OTEL_RESOURCE_ATTRIBUTES",
    "PLAYWRIGHT_BROWSERS_PATH"
] as const;

/**
The browser tester reaches only Playwright. Playwright reaches its backend
through the shared gateway, like every other managed server: the registration
the base configuration carries is the gateway-facing adapter, and the gateway
provisions the browser confined to this session's workspace.
*/
function browserTesterCodexOverrides(options: ProviderAgentOptions): readonly string[] {
    const subagent = roleSubagent(BROWSER_TESTER_ROLE, options.repositoryRoot);
    const grant = boundedRoleGrant(subagent, "playwright");
    const baseConfig = parseTomlFile(path.join(options.codexHome, CODEX_CONFIG_FILE), "base Codex configuration", false);
    return [
        ...boundedRoleOverrides(subagent, baseConfig, "playwright", options.repositoryRoot),
        "mcp_servers.playwright.enabled=true",
        `mcp_servers.playwright.default_tools_approval_mode=${JSON.stringify(grant.approval)}`,
        `mcp_servers.playwright.enabled_tools=${JSON.stringify(grant.tools)}`,
        `mcp_servers.playwright.env_vars=${JSON.stringify(grant.envVars)}`,
        `mcp_servers.playwright.env={CODEX_HOME=${JSON.stringify(options.codexHome)},AUTODEV_REPO_ROOT=${JSON.stringify(options.repositoryRoot)},AUTODEV_NODE_BIN=${JSON.stringify(process.execPath)}}`
    ];
}

/**
The playtester reaches only the local, trusted Playtesting MCP transport.
Playtest MCP enablement never happens globally; it is only ever injected for
this one role's own Codex invocation.
*/
function playtesterCodexOverrides(options: ProviderAgentOptions): readonly string[] {
    const subagent = roleSubagent(PLAYTESTER_ROLE, options.repositoryRoot);
    const grant = boundedRoleGrant(subagent, "playtest");
    const baseConfig = parseTomlFile(path.join(options.codexHome, CODEX_CONFIG_FILE), "base Codex configuration", false);
    return [
        ...boundedRoleOverrides(subagent, baseConfig, "playtest", options.repositoryRoot),
        ...playtestMcpLaunchOverrides(baseConfig),
        `mcp_servers.playtest.enabled_tools=${JSON.stringify(grant.tools)}`,
        `mcp_servers.playtest.env_vars=${JSON.stringify(grant.envVars)}`
    ];
}

function providerCodexArguments(
    options: ProviderAgentOptions,
    settings: RoleExecutionSettings,
    isAnalystDispatch: boolean,
    executionEnvironment: NodeJS.ProcessEnv,
    allocation: SpecializedRoleAllocation
): string[] {
    const arguments_ = ["--strict-config", "-C", options.workspace, "--model", allocation.model];
    // A null allocation effort means the Router leaves the native default
    // unspecified; do not replace it with an independently selected role value.
    const effort = allocation.reasoningEffort;
    if (effort) {
        arguments_.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
    }
    if (settings.reasoningSummary) {
        arguments_.push("-c", `model_reasoning_summary=${settings.reasoningSummary}`);
    }
    if (isAnalystDispatch) {
        const sourceCodexHome =
            executionEnvironment.AUTODEV_PLAYTEST_ANALYST_SOURCE_CODEX_HOME?.trim() ||
            executionEnvironment.CODEX_HOME?.trim() ||
            path.join(executionEnvironment.AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME?.trim() || homedir(), ".codex");
        arguments_.push(...analystCodexOverrides(options, sourceCodexHome).flatMap((override) => ["-c", override]));
    }
    if (options.role === BROWSER_TESTER_ROLE) {
        arguments_.push(...browserTesterCodexOverrides(options).flatMap((override) => ["-c", override]));
    }
    if (options.role === PLAYTESTER_ROLE) {
        arguments_.push(...playtesterCodexOverrides(options).flatMap((override) => ["-c", override]));
    }
    arguments_.push("exec", "--ephemeral", "--json", "--skip-git-repo-check", buildProviderPrompt(options.prompt, settings));
    return arguments_;
}

async function checkProviderAgentRole(
    options: ProviderAgentOptions,
    environment: NodeJS.ProcessEnv,
    execute: NonNullable<ProviderAgentDependencies["runCodex"]>
): Promise<number> {
    const result = await execute(options.codexBinary, ["--strict-config", "-C", options.repositoryRoot, "exec", "--help"], environment, true);
    if (result !== 0) {
        throw new Error(`Codex role validation failed for ${options.role}`);
    }
    process.stdout.write(`role=${options.role} status=ready\n`);
    return 0;
}

export function buildProviderPrompt(prompt: string, settings: RoleExecutionSettings): string {
    return [
        "Provider-neutral role instructions:",
        settings.developerInstructions,
        "Tool invocation:",
        "This Runtime launches roles in AutoDev Code Mode. When MCP tools are provided in Code Mode, call them only from the `exec` JavaScript tool using exact `tools.mcp__<server>__<tool>` names advertised in `ALL_TOOLS`. Provider-managed bridge roles may instead expose their role-scoped MCP tools through the provider's native MCP interface; use only tools actually exposed there. Dotted names in role instructions describe operations and are not necessarily callable syntax. Never infer tool absence from the parent session's tool list, and never compensate by enabling or probing an unrelated/global MCP server. If neither authorized surface exposes the role's tools, report that boundary and stop. Do not invoke shell, filesystem, network, or unconfigured tools.",
        "Bounded task:",
        prompt
    ].join("\n");
}

async function codexCheckStatus(binary: string, arguments_: string[], environment: NodeJS.ProcessEnv): Promise<number> {
    const result = await runCommand(binary, arguments_, { stdio: "ignore", env: environment });
    return result.status ?? 1;
}

function openSpecializedReceipt(file: string): number {
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd);
        if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.size > 0 ||
            hasModeBits(stat.mode, 0o077) ||
            (process.getuid && stat.uid !== process.getuid())
        ) {
            throw new Error("Specialized execution receipt is not a private, unused record.");
        }
        return fd;
    } catch (error) {
        closeSync(fd);
        throw error;
    }
}

function spawnSpecializedSupervisor(recovery?: SpecializedExecutionRecovery) {
    const receipt = recovery ? openSpecializedReceipt(recovery.receiptPath) : undefined;
    try {
        return spawn(
            process.execPath,
            [
                path.join(import.meta.dirname, "../xacpx/executor-supervisor.ts"),
                receipt === undefined ? "--no-receipt" : "--receipt",
                "--specialized"
            ],
            { detached: true, env: {}, stdio: ["ignore", "inherit", "inherit", "ipc", receipt ?? "ignore"] }
        );
    } finally {
        if (receipt !== undefined) closeSync(receipt);
    }
}

export async function runCodex(
    binary: string,
    arguments_: string[],
    environment: NodeJS.ProcessEnv,
    isCheckOnly: boolean,
    signal?: AbortSignal,
    recovery?: SpecializedExecutionRecovery
): Promise<number> {
    signal?.throwIfAborted();
    if (isCheckOnly) return codexCheckStatus(binary, arguments_, environment);
    const child = spawnSpecializedSupervisor(recovery);
    const finished = Promise.withResolvers<number | null>();
    let interruptedBy: NodeJS.Signals | null = null;
    let settlementDeadline: NodeJS.Timeout | undefined;
    let supervisorFailure: string | undefined;
    const handlers = new Map<NodeJS.Signals, () => void>();
    const disconnect = (): void => {
        if (child.connected) child.disconnect();
    };
    const boundSettlement = (): void => {
        settlementDeadline ??= setTimeout(() => {
            // Never kill the independent supervisor merely because the
            // caller's wait expired. Its durable reservation remains held.
            disconnect();
            child.unref();
            finished.resolve(null);
        }, 45_000);
    };
    const stop = (terminationSignal: NodeJS.Signals): void => {
        if (interruptedBy !== null) return;
        interruptedBy = terminationSignal;
        boundSettlement();
        if (child.connected) {
            try {
                child.send({ type: "close", signal: terminationSignal }, (error) => {
                    if (error) disconnect();
                });
            } catch {
                disconnect();
            }
        }
    };
    const onAbort = (): void => stop("SIGTERM");
    child.once("exit", (code) => finished.resolve(code ?? 2));
    child.once("disconnect", boundSettlement);
    child.on("message", (message: unknown) => {
        if (!isRecord(message)) return;
        if (message.type === "startup_failed" && typeof message.message === "string") supervisorFailure = message.message;
        if (message.type === "cleanup_failed") supervisorFailure = "Specialized executor cleanup could not be verified.";
    });
    child.on("error", () => {
        if (child.pid === undefined) finished.resolve(2);
        else stop("SIGTERM");
    });
    for (const terminationSignal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        const handler = (): void => stop(terminationSignal);
        handlers.set(terminationSignal, handler);
        process.on(terminationSignal, handler);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
        await once(child, "spawn");
        if (interruptedBy === null && recovery) {
            if (child.pid === undefined) throw new Error("Specialized supervisor PID unavailable.");
            await recovery.authorizeSupervisor(child.pid);
        }
        if (interruptedBy === null && child.connected) {
            const launch: ExecutorLaunch = {
                program: binary,
                programArgs: [],
                args: arguments_,
                env: Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined)),
                cwd: process.cwd(),
                command: "codex",
                provider: "codex",
                routingProvider: recovery?.provider ?? "codex"
            };
            await new Promise<void>((resolve, reject) => {
                child.send({ type: "start", launch }, (error) => (error ? reject(error) : resolve()));
            });
        } else stop("SIGTERM");
        const exitCode = await finished.promise;
        if (exitCode === null) throw new Error("Specialized executor settlement could not be observed; reservation retained.");
        if (supervisorFailure && interruptedBy === null) throw new Error(supervisorFailure);
        return exitCode;
    } catch (error) {
        stop("SIGTERM");
        disconnect();
        await finished.promise;
        throw error;
    } finally {
        child.off("disconnect", boundSettlement);
        if (settlementDeadline) clearTimeout(settlementDeadline);
        signal?.removeEventListener("abort", onAbort);
        for (const [terminationSignal, handler] of handlers) process.removeListener(terminationSignal, handler);
    }
}

interface ProviderAgentRuntimeEnvironment {
    readonly analystDispatch: boolean;
    readonly execution: NodeJS.ProcessEnv;
}

function requestedProviderAgentRole(argv: readonly string[]): string {
    let role = "default";
    for (let index = 0; index < argv.length; index += 1) {
        if (argv[index] === "--role") role = argv[index + 1] ?? "";
    }
    return role;
}

function providerAgentRuntimeEnvironment(environment: NodeJS.ProcessEnv): ProviderAgentRuntimeEnvironment {
    if (environment.AUTODEV_PLAYTEST_ANALYSIS_MODE !== "1") {
        const sourceHome = environment.HOME?.trim() || homedir();
        const sourceCodexHome = environment.CODEX_HOME?.trim() || path.join(sourceHome, ".codex");
        const loaded = loadEnvironmentFile(environment.CODEX_ENV_FILE?.trim() || path.join(sourceCodexHome, ".env"), environment);
        // Control credentials belong to Runtime-owned MCP processes, not this
        // provider-agent process. Playtest's dedicated token is read from the
        // protected secret file by the MCP.
        delete loaded.AUTODEV_CONTROL_API_TOKEN;
        delete loaded.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
        delete loaded.AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN;
        delete loaded.MINIMAX_API_KEY;
        delete loaded.AUTODEV_CHATGPT_TUNNEL_API_KEY;
        return {
            analystDispatch: false,
            execution: loaded
        };
    }
    const sourceHome = environment.AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME?.trim() || environment.HOME?.trim() || homedir();
    const sourceCodexHome =
        environment.AUTODEV_PLAYTEST_ANALYST_SOURCE_CODEX_HOME?.trim() || environment.CODEX_HOME?.trim() || path.join(sourceHome, ".codex");
    const setupEnvironment = loadEnvironmentFile(environment.CODEX_ENV_FILE?.trim() || path.join(sourceCodexHome, ".env"), environment);
    return {
        analystDispatch: true,
        execution: prepareAnalystCodexHome(setupEnvironment)
    };
}

/**
Trusted launcher connection; never forwarded to the provider process.
*/
export async function allocateSpecializedRole(role: string, codexHome: string): Promise<SpecializedRoleAllocation> {
    const identity = randomUUID();
    const client = new SharedRouterStateClient({
        socketPath: routerSharedStateSocketPath(ingressControlSocketPath(codexHome)),
        generationId: identity,
        clientKind: "standalone-allocation",
        onSync: () => {}
    });
    try {
        await client.connectAndSync();
        const allocation = await client.call("reserve_specialized_turn", {
            role,
            subject: identity,
            sessionId: identity
        });
        if (
            !isRecord(allocation) ||
            typeof allocation.provider !== "string" ||
            // The turn is executed by the provider's own executable, so the
            // allocation has to name a provider whose transport declares the
            // capability. A provider that cannot run a specialized turn is not a
            // provider this launcher can serve, whatever the response says.
            providerCapabilities(allocation.provider).specializedExecutor !== true ||
            typeof allocation.id !== "string" ||
            typeof allocation.receiptPath !== "string" ||
            !path.isAbsolute(allocation.receiptPath) ||
            path.basename(allocation.receiptPath) !== allocation.id + ".receipt" ||
            typeof allocation.model !== "string" ||
            !allocation.model.trim() ||
            (allocation.reasoningEffort !== null && typeof allocation.reasoningEffort !== "string")
        ) {
            throw new Error("Invalid Router specialized allocation response.");
        }
        const { id, model, reasoningEffort, receiptPath, provider } = allocation;
        return {
            model,
            reasoningEffort,
            signal: client.disconnectSignal,
            recovery: {
                receiptPath,
                provider,
                async authorizeSupervisor(pid) {
                    const reply = await client.call("authorize_specialized_turn", { id, pid });
                    if (!isRecord(reply) || reply.ok !== true) throw new Error("Router refused specialized supervisor registration.");
                }
            },
            async release() {
                try {
                    const reply = await client.call("release_managed_turn", { id });
                    if (!isRecord(reply) || reply.ok !== true) throw new Error("Specialized turn settlement is unverified; reservation retained.");
                } finally {
                    client.close();
                }
            }
        };
    } catch (error) {
        client.close();
        throw new Error("Canonical Router allocation unavailable: " + errorMessage(error), { cause: error });
    }
}

export async function runProviderAgent(
    argv: readonly string[],
    environment: NodeJS.ProcessEnv,
    dependencies: ProviderAgentDependencies = {}
): Promise<number> {
    if (argv.some((argument) => argument === "--help" || argument === "-h")) {
        process.stdout.write(`${usage()}\n`);
        return 0;
    }
    const requestedRole = requestedProviderAgentRole(argv);
    const isAnalystDispatch = requestedRole === PLAYTEST_ANALYST_ROLE;
    if (!isAnalystDispatch && environment.AUTODEV_PLAYTEST_ANALYSIS_MODE === "1") {
        throw new Error("The isolated Playtesting analysis context is analyst-only.");
    }
    const runtimeEnvironment = providerAgentRuntimeEnvironment(
        isAnalystDispatch ? { ...environment, AUTODEV_PLAYTEST_ANALYSIS_MODE: "1" } : environment
    );
    const options = parseProviderAgentArguments(argv, runtimeEnvironment.execution);
    const execute = dependencies.runCodex ?? runCodex;
    if (options.checkOnly) {
        return checkProviderAgentRole(options, runtimeEnvironment.execution, execute);
    }
    if (!options.prompt) {
        throw new Error("Provide --prompt or --prompt-file (use --prompt-file - for stdin).");
    }
    const settings = readRoleExecutionSettings(options.role, options.repositoryRoot);
    if (runtimeEnvironment.analystDispatch && !settings.readOnly) {
        throw new Error("Playtest analyst dispatch requires a read-only role.");
    }
    const providerEnvironment = providerCodexEnvironment(options, runtimeEnvironment.execution, runtimeEnvironment.analystDispatch);
    // Analyst HOME is intentionally isolated; admission belongs to the
    // operator's installed Router, not a private second routing instance.
    const sourceCodexHome = runtimeEnvironment.analystDispatch
        ? runtimeEnvironment.execution.AUTODEV_PLAYTEST_ANALYST_SOURCE_CODEX_HOME?.trim()
        : options.codexHome;
    if (!sourceCodexHome) throw new Error("Missing operator Codex home for Router allocation.");
    const allocation = await (dependencies.allocate ?? allocateSpecializedRole)(options.role, sourceCodexHome);
    try {
        allocation.signal.throwIfAborted();
        if (!dependencies.runCodex && !allocation.recovery) throw new Error("Specialized execution requires durable Router recovery registration.");
        const arguments_ = providerCodexArguments(options, settings, runtimeEnvironment.analystDispatch, runtimeEnvironment.execution, allocation);
        return await execute(options.codexBinary, arguments_, providerEnvironment, false, allocation.signal, allocation.recovery);
    } finally {
        try {
            await allocation.release();
        } catch {
            // Preserve the original execution outcome. Ingress retains the
            // durable reservation and independently reconciles its receipt.
            // A lost release acknowledgement must not invite a replay.
            writeErrorLine("Specialized Router allocation release failed; settlement may remain unverified.");
        }
    }
}

function reportProviderAgentFailure(error: unknown): void {
    writeErrorLine(`run-provider-agent: ${errorMessage(error)}`);
    process.exitCode = 2;
}

function reportProviderAgentStatus(status: number): void {
    process.exitCode = status;
}

async function runEntryPoint(): Promise<void> {
    try {
        const status = await runProviderAgent(process.argv.slice(2), process.env);
        reportProviderAgentStatus(status);
    } catch (error: unknown) {
        reportProviderAgentFailure(error);
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
