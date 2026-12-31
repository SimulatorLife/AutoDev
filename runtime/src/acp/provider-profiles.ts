/**
Provider-agnostic ACP isolation profiles and `github-worker` opencli dispatch specs.

Every ACP provider derives its authorized MCP servers, shell availability,
read-only tier, hooks flag, and skills from the single canonical execution
contract (`config/execution-contract.json`). Where a provider CLI lacks native
flags to disable built-in tools, prompts, skills, or MCPs, the profile records
the exact enforcement boundary truthfully (`enforced`, `runtime_permission_guard`,
or `unverified_gap`) instead of claiming uniform CLI-level isolation, and
AutoDev's ACP `session/request_permission` boundary enforces the canonical role
contract uniformly across all providers.
*/

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { McpServer } from "@agentclientprotocol/sdk";
import {
    acpExecutorCommand,
    type AcpProviderId,
    findAcpExecutor,
    findVendorCliBinary,
    MCODE_MANAGED_REGION,
    mcodeManagedProfileDirectory,
    mcodeModelApiProfileDirectory
} from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { autodevHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { configuredRoleExposure, roleContract } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { gitCommitIdentityEnvironment } from "@simulatorlife/autodev-runtime/shared/git-commit-identity";
import { managedToolchainPath } from "@simulatorlife/autodev-runtime/shared/managed-toolchain";
import type { ModelApiSpec } from "@simulatorlife/autodev-runtime/shared/model-api-providers";
import { COPILOT_DECLARED_MODEL_IDS, COPILOT_DEFAULT_MODEL } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";
import { resolveManagedSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";

import { issueLaunchGrant } from "../mcp/gateway-admission.ts";
import { MCP_ATTRIBUTION_CONTEXT_ENV, MCP_GRANT_ENV } from "../mcp/gateway-client.ts";
import { claudeAcpAuthEnvironment } from "../providers/claude-credential.ts";
import { antigravitySessionDirectoryName } from "./antigravity-session-data.ts";

export type AcpIsolationEnforcement = "enforced" | "runtime_permission_guard" | "unverified_gap";

export interface AcpProviderIsolationSurface {
    readonly nativeTools: AcpIsolationEnforcement;
    readonly nativePrompts: AcpIsolationEnforcement;
    readonly nativeSkills: AcpIsolationEnforcement;
    readonly nativeMcps: AcpIsolationEnforcement;
    /**
    How the role prompt reaches the agent: as its system prompt, through
    `session/new` or a launch argument, or ahead of the first message.
    */
    readonly systemPromptInjection: "session_meta" | "launch_argument" | "initial_turn";
    readonly gaps: readonly string[];
}

export interface AcpProfileOptions {
    readonly provider: AcpProviderId;
    /**
  The AutoDev routing provider the turn was allocated to. It names the provider
  an operator sees; `provider` names the executor program that runs the turn.
  Several routing providers share one executor: MiniMax runs in the MiniMax
  Code executor, and so does a model-API provider hosted there.
  */
    readonly routingProvider?: string;
    /**
  Present when the routing provider is a model-API provider hosted by this
  executor: its declaration and the environment variable that carries its
  key. The executor is handed that key and nothing else of the provider's.
  */
    readonly modelApi?: AcpModelApiLaunch;
    readonly role: string;
    readonly model: string;
    readonly cwd: string;
    readonly systemPrompt: string;
    readonly sessionId: string;
    readonly parentCoordinator?: string;
    readonly reasoningEffort?: string | null;
    readonly env?: NodeJS.ProcessEnv;
}

export interface AcpModelApiLaunch {
    readonly spec: ModelApiSpec;
    readonly envKey: string;
}

export interface AcpProviderLaunchSpec {
    readonly provider: AcpProviderId;
    /**
  The AutoDev routing provider this turn was allocated to.
  */
    readonly routingProvider: string;
    /**
  The model-API declaration when the routing provider is a model-API
  provider this executor hosts; null for a provider's own harness.
  */
    readonly modelApi: ModelApiSpec | null;
    readonly role: string;
    readonly model: string;
    readonly reasoningEffort?: string | null;
    /**
  The executor's name, as an operator would type it.
  */
    readonly command: string;
    /**
  The file that is spawned. A Runtime-shipped adapter runs its package's
  entry script under the Runtime's own Node; a vendor CLI is the executable
  found through the same lookups the Runtime's CLI-version reader uses.
  When the executor is not installed this is `command` itself, and the
  spawn then fails the turn as a missing executor.
  */
    readonly program: string;
    /**
  What `program` needs before the executor's own arguments: the adapter's
  entry script when `program` is Node, otherwise nothing.
  */
    readonly programArgs: readonly string[];
    /**
  The executor's own command-line arguments.
  */
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    /**
  The `_meta` of the session's `session/new` request: the configuration an
  adapter reads per session instead of from its command line. Null for an
  executor that takes none.
  */
    readonly sessionMeta: Readonly<Record<string, unknown>> | null;
    readonly cwd: string;
    readonly systemPrompt: string;
    readonly readOnly: boolean;
    readonly shell: boolean;
    readonly hooks: boolean;
    readonly skills: readonly string[];
    readonly mcpServers: readonly string[];
    readonly acpMcpServers: readonly McpServer[];
    readonly isolation: AcpProviderIsolationSurface;
    readonly compactionManagedByProvider: true;
}

const COPILOT_EXCLUDED_NATIVE_TOOLS = ["view", "edit", "create", "apply_patch", "glob", "grep", "task", "web_search", "web_fetch"] as const;

/**
The host variables an executor needs to start and find its own sign-in:
where it lives and runs, who runs it, and the locale. Nothing else from the
Runtime's environment is handed over -- backend credentials stay with the
gateway and Runtime tokens stay with the Runtime.
*/
const EXECUTOR_HOST_VARIABLES = ["USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"] as const;

/**
The host part of an executor's environment. The executor's own directory
leads PATH, so the tools installed beside it (its CLI, its helpers) resolve
the same way it did.
*/
function executorHostEnvironment(environment: NodeJS.ProcessEnv, program: string): Record<string, string> {
    const host: Record<string, string> = {
        HOME: environment.HOME?.trim() || homedir()
    };
    for (const name of EXECUTOR_HOST_VARIABLES) {
        const value = environment[name];
        if (value) host[name] = value;
    }
    const searchPath = managedToolchainPath(environment).split(path.delimiter).filter(Boolean);
    const programDirectory = path.isAbsolute(program) ? path.dirname(program) : null;
    host.PATH = [...new Set([...searchPath.slice(0, 1), ...(programDirectory ? [programDirectory] : []), ...searchPath.slice(1)])].join(
        path.delimiter
    );
    return host;
}

function sharedIsolationEnvironment(options: AcpProfileOptions, contract: ReturnType<typeof roleContract>, program: string): Record<string, string> {
    const homeDirectory = autodevHome(options.env);
    const routingProvider = options.routingProvider?.trim() || options.provider;
    return {
        ...executorHostEnvironment(options.env ?? process.env, program),
        ...gitCommitIdentityEnvironment({ role: options.role, provider: routingProvider }),
        AUTODEV_HOME: homeDirectory,
        AUTODEV_AGENT_ROLE: options.role,
        AUTODEV_PROVIDER: options.provider,
        AUTODEV_MODEL: options.model,
        AUTODEV_SESSION_ID: options.sessionId,
        AUTODEV_MCP_WORKSPACE: options.cwd,
        AUTODEV_ROLE_SHELL_ENABLED: contract.shell === false ? "0" : "1",
        AUTODEV_ROLE_HOOKS_ENABLED: contract.hooks === false ? "0" : "1",
        ...(contract.readOnly === true && { AUTODEV_MCP_READ_ONLY: "1" })
    };
}

/**
The gateway client of the executing Runtime generation.
*/
function resolveGatewayClientPath(): string {
    return realpathSync(new URL("../mcp/gateway-client.ts", import.meta.url));
}

/**
The role's MCP servers, each reached through the shared gateway by the
gateway client under this session's own grant: the session is admitted in its
workspace and role, and the provider process never holds a backend launch,
a remote URL or a backend credential.
*/
function buildAcpMcpServers(options: AcpProfileOptions, contract: ReturnType<typeof roleContract>): McpServer[] {
    if (contract.mcp.length === 0) return [];
    const { grant, attributionContext } = issueLaunchGrant({
        env: options.env ?? process.env,
        launchDirectory: options.cwd,
        role: options.role,
        session: options.sessionId,
        provider: options.routingProvider?.trim() || options.provider,
        model: options.model,
        ...(options.parentCoordinator && { parentCoordinator: options.parentCoordinator })
    });
    const client = resolveGatewayClientPath();
    const environment = options.env ?? process.env;
    const home = environment.HOME?.trim() || homedir();
    const handedOver = [
        { name: MCP_GRANT_ENV, value: grant },
        ...(attributionContext ? [{ name: MCP_ATTRIBUTION_CONTEXT_ENV, value: attributionContext }] : []),
        { name: "HOME", value: home },
        {
            name: "CODEX_HOME",
            value: environment.CODEX_HOME?.trim() || path.join(home, ".codex")
        }
    ];
    return contract.mcp.map((name) => ({
        name,
        command: process.execPath,
        args: [client, name],
        env: handedOver
    }));
}

/**
The MiniMax Code profile and credentials a turn launches with. A hosted
model-API turn runs against its own managed profile: a MiniMax-sign-in-free
configuration that registers the model-API providers and trims the main agent
to what their models can carry, and it is handed only the hosted provider's
key. Any other MiniMax Code turn runs against the managed MiniMax profile with
the MiniMax key.
*/
function mcodeLaunchProfile(
    options: AcpProfileOptions,
    autodevHomeDirectory: string
): { readonly directory: string; readonly credentials: Readonly<Record<string, string>> } {
    const environment = options.env ?? process.env;
    const modelApi = options.modelApi;
    if (modelApi) {
        const key = resolveManagedSecret(modelApi.envKey, environment);
        return { directory: mcodeModelApiProfileDirectory(autodevHomeDirectory), credentials: key ? { [modelApi.envKey]: key } : {} };
    }
    const key = resolveManagedSecret("MINIMAX_API_KEY", environment);
    return { directory: mcodeManagedProfileDirectory(autodevHomeDirectory), credentials: key ? { MINIMAX_API_KEY: key } : {} };
}

/**
Build the ACP launch specification for one provider and role from the canonical
execution contract. Fails closed if `options.role` is undeclared.
*/
export function buildAcpProviderLaunchSpec(options: AcpProfileOptions): AcpProviderLaunchSpec {
    const contract = roleContract(options.role);
    const mcpServers = [...contract.mcp];
    const skills = Array.isArray(contract.skills) ? contract.skills.filter((s): s is string => typeof s === "string") : [];
    const isReadOnly = contract.readOnly === true;
    const isShell = contract.shell !== false;
    const isHooks = contract.hooks !== false;
    const command = acpExecutorCommand(options.provider);
    const { program, programArgs } = findAcpExecutor(options.provider, options.env ?? process.env) ?? { program: command, programArgs: [] };
    const baseEnvironment = sharedIsolationEnvironment(options, contract, program);
    const acpMcpServers = buildAcpMcpServers(options, contract);

    const sharedFields = {
        command,
        program,
        programArgs,
        routingProvider: options.routingProvider?.trim() || options.provider,
        modelApi: options.modelApi?.spec ?? null,
        role: options.role,
        model: options.model,
        reasoningEffort: options.reasoningEffort ?? null,
        cwd: options.cwd,
        systemPrompt: options.systemPrompt,
        readOnly: isReadOnly,
        shell: isShell,
        hooks: isHooks,
        skills,
        mcpServers,
        acpMcpServers,
        sessionMeta: null,
        compactionManagedByProvider: true as const
    };

    switch (options.provider) {
        case "claude": {
            const binary = findVendorCliBinary("claude", options.env ?? process.env);
            const claudeAuthEnvironment = claudeAcpAuthEnvironment(options.env);
            return {
                ...sharedFields,
                provider: "claude",
                // The adapter is not the Claude CLI: it ignores CLI flags on its
                // own command line. It starts the CLI itself, from the system
                // prompt and the Agent SDK options of `session/new` `_meta`.
                args: [],
                sessionMeta: {
                    systemPrompt: options.systemPrompt,
                    claudeCode: {
                        options: {
                            tools: [],
                            strictMcpConfig: true,
                            // User-level settings carry AutoDev's agent baseline
                            // (`~/.claude/rules/`), the instructions every role shares.
                            settingSources: ["user"],
                            skills,
                            allowDangerouslySkipPermissions: false,
                            ...(!isHooks && { settings: { disableAllHooks: true } }),
                            extraArgs: { "disable-slash-commands": null },
                            ...(options.reasoningEffort && { effort: options.reasoningEffort })
                        }
                    }
                },
                env: {
                    ...baseEnvironment,
                    ...(binary && { CLAUDE_CODE_EXECUTABLE: binary }),
                    ...claudeAuthEnvironment,
                    // The adapter starts the session on this exact model and
                    // reports it back. The SDK `model` option would run the same
                    // model, but an older version is then reported as `default`.
                    ANTHROPIC_MODEL: options.model,
                    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1"
                },
                isolation: {
                    nativeTools: "enforced",
                    nativePrompts: "enforced",
                    nativeSkills: "unverified_gap",
                    nativeMcps: "enforced",
                    systemPromptInjection: "session_meta",
                    gaps: [
                        "claude passes the role skill allowlist to the native SDK and disables slash commands, but actual Skill invocation filtering remains unverified; user-level hooks are enabled only for roles allowing them (managed administrator policy retains precedence)"
                    ]
                }
            };
        }
        case "antigravity": {
            const agyAgent = `autodev-${options.role}`;
            const isolatedAppDirectory = antigravitySessionDirectoryName(baseEnvironment.AUTODEV_HOME, options.sessionId);
            return {
                ...sharedFields,
                provider: "antigravity",
                // agy still loads user-level rules from ~/.gemini/config/rules/
                // under --include-default-customizations=false and an isolated
                // --app-data-dir (verified live on agy 1.5.25), so the shared
                // AutoDev agent baseline reaches the role.
                args: ["acp", "--stdio", "--agent", agyAgent, "--include-default-customizations=false", "--app-data-dir", isolatedAppDirectory],
                env: baseEnvironment,
                isolation: {
                    nativeTools: "runtime_permission_guard",
                    nativePrompts: "runtime_permission_guard",
                    nativeSkills: "enforced",
                    nativeMcps: "enforced",
                    systemPromptInjection: "initial_turn",
                    gaps: [
                        'agy acp does not expose a CLI --tools "" or --system-prompt flag; native tool denial and system prompt injection are enforced at AutoDev\'s ACP permission/turn boundary'
                    ]
                }
            };
        }
        case "copilot": {
            const cliArguments = [
                "--acp",
                "--stdio",
                // Custom instructions stay enabled: the shared AutoDev agent
                // baseline reaches Copilot as a user-level instruction file
                // (~/.copilot/instructions/agent-baseline.instructions.md).
                "--disable-builtin-mcps",
                "--excluded-tools",
                COPILOT_EXCLUDED_NATIVE_TOOLS.join(",")
            ];
            if (options.model !== COPILOT_DEFAULT_MODEL) {
                if (!COPILOT_DECLARED_MODEL_IDS.has(options.model)) {
                    throw new Error("Copilot ACP model ID is outside the documented declaration.");
                }
                cliArguments.push("--model", options.model);
            }
            if (options.reasoningEffort) {
                cliArguments.push("--reasoning-effort", options.reasoningEffort);
            }
            return {
                ...sharedFields,
                provider: "copilot",
                args: cliArguments,
                env: baseEnvironment,
                isolation: {
                    nativeTools: "runtime_permission_guard",
                    nativePrompts: "enforced",
                    nativeSkills: "unverified_gap",
                    nativeMcps: "enforced",
                    systemPromptInjection: "initial_turn",
                    gaps: [
                        "copilot --excluded-tools covers a fixed list of native file/task tools and lacks a --disable-bundled-skills or --system-prompt CLI flag; AutoDev enforces full role boundaries at ACP session/request_permission and initial turn",
                        "copilot loads custom instructions so the shared AutoDev agent baseline reaches the role; the workspace's AGENTS.md, CLAUDE.md and .github instruction files and any operator-written ~/.copilot instructions load too"
                    ]
                }
            };
        }
        case "mcode": {
            const profile = mcodeLaunchProfile(options, baseEnvironment.AUTODEV_HOME!);
            return {
                ...sharedFields,
                provider: "mcode",
                // Replaces MiniMax Code's own identity text, about 14 KB on web
                // research and terminal conversation, with the role's.
                args: ["acp", ...(options.systemPrompt.trim() ? ["--system-prompt", options.systemPrompt.trim()] : [])],
                env: {
                    ...baseEnvironment,
                    // MiniMax Code reads its profile from MINIMAX_DATA_DIR; it never
                    // reads MCODE_HOME, so the AutoDev-managed profile is handed over
                    // here.
                    MINIMAX_DATA_DIR: profile.directory,
                    MAVIS_REGION: MCODE_MANAGED_REGION.native,
                    ...profile.credentials
                },
                isolation: {
                    nativeTools: "runtime_permission_guard",
                    nativePrompts: "runtime_permission_guard",
                    nativeSkills: "runtime_permission_guard",
                    nativeMcps: "runtime_permission_guard",
                    systemPromptInjection: "launch_argument",
                    gaps: [
                        options.modelApi
                            ? "mcode acp hosts the model-API provider from the AutoDev-managed model-API profile, whose native AGENTS.md, hooks.json and permission.json are generated by RuleSync and whose main agent carries only the core file and shell tools, with role MCP tools reached through deferred tool search; role boundaries are enforced at AutoDev's ACP permission/turn boundary and by the profile's native hooks"
                            : "mcode acp runs against the AutoDev-managed MINIMAX_DATA_DIR profile, whose native AGENTS.md, hooks.json and permission.json are generated by RuleSync; role boundaries are enforced at AutoDev's ACP permission/turn boundary and by the profile's native hooks"
                    ]
                }
            };
        }
        case "codex": {
            const binary = findVendorCliBinary("codex", options.env ?? process.env);
            return {
                ...sharedFields,
                provider: "codex",
                args: [],
                // The adapter documents CODEX_CONFIG as the session config
                // override. AUTODEV_MODEL alone is diagnostic, not a model selector.
                env: {
                    ...baseEnvironment,
                    ...(binary && { CODEX_PATH: binary }),
                    // Codex ACP otherwise discards session/new registrations whose names
                    // occur in any native config layer, even disabled entries. The
                    // session grant, not the root client registration, is authoritative.
                    DISABLE_MCP_CONFIG_FILTERING: "true",
                    AUTODEV_MANAGED_GATEWAY_CLIENT: resolveGatewayClientPath(),
                    CODEX_CONFIG: JSON.stringify({
                        model: options.model,
                        ...(options.reasoningEffort && {
                            model_reasoning_effort: options.reasoningEffort
                        }),
                        // Await the role's MCP inventory before the first turn.
                        // A short optional startup grace can omit XACPX on a loaded host.
                        mcp_optional_startup_grace_ms: 0,
                        // Suppress inherited managed registrations outside this role.
                        // Authorized registrations are supplied once via session/new.
                        mcp_servers: Object.fromEntries(
                            configuredRoleExposure("mcp")
                                .filter(({ name }) => !mcpServers.includes(name))
                                .map(({ name }) => [name, { enabled: false, command: process.execPath, args: [resolveGatewayClientPath(), name] }])
                        ),
                        // Keep native delegation disabled even if the model selects V2.
                        agents: { enabled: false },
                        features: { multi_agent_v2: false }
                    })
                },
                isolation: {
                    nativeTools: "runtime_permission_guard",
                    nativePrompts: "runtime_permission_guard",
                    nativeSkills: "runtime_permission_guard",
                    nativeMcps: "runtime_permission_guard",
                    systemPromptInjection: "initial_turn",
                    gaps: [
                        "codex-acp accepts no CLI tool/prompt isolation flags; CODEX_CONFIG disables native multi-agent tools with agents.enabled=false and features.multi_agent_v2=false, while AutoDev enforces remaining role boundaries at ACP session/request_permission and initial turn"
                    ]
                }
            };
        }
        default: {
            const unreachable: never = options.provider;
            throw new Error(`Unsupported ACP provider: ${String(unreachable)}`);
        }
    }
}
