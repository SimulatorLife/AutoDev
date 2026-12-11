import { rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { autodevHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import type { KeychainDependencies } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourcePath, resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { runCheckedCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";

import { requireSupportedNodeRuntime } from "../config/node-runtime.ts";
import { checkChatgptBrowserBridgeReadiness } from "../mcp/chatgpt-browser-turns.ts";
import type { OpencliBrowserBridgeIncompatibility } from "../shared/opencli-bridge-readiness.ts";
import { CHATGPT_TUNNEL_API_KEY_ENV, type ChatgptTunnelMode } from "./chatgpt-tunnel-install.ts";
import { createCodexMcpSource } from "./codex-mcp-source.ts";
import { APPROVE_COMMAND_CATALOGUE_FLAG } from "./command-catalogue-approval.ts";
import {
    installAntigravity,
    installCocoIndex,
    installCodeGraphContext,
    installGitHubMcpServer,
    installPythonLanguageServer,
    resolveDependencyOptions
} from "./dependencies.ts";
import { materializeInstallation, runtimeModules } from "./install-materializer.ts";
import {
    checkRequiredKeychainSecrets,
    ensureBridgeRouterAuth,
    ensureIngressControlSecret,
    REQUIRED_INSTALL_KEYCHAIN_SECRETS
} from "./install-state.ts";
import { installedServiceRunner } from "./mcp-gateway-service.ts";
import { requireGatewayXacpxReady } from "./mcp-gateway-task-listing.ts";

export interface InstallCommandOptions {
    readonly repositoryRoot?: string;
    readonly home?: string;
    readonly codexHome?: string;
    readonly keychainDeps?: KeychainDependencies;
}

interface InstallFlags {
    materializeOnly: boolean;
    rotateIngressSecret: boolean;
    chatgptTunnel: ChatgptTunnelMode;
    /**
  The command catalogue digest the operator approved on this command line.
  */
    approveCommandCatalogue?: string;
}

/**
The ChatGPT tunnel mode a flag selects; only one of them may be chosen.
*/
function parseChatgptTunnelMode(current: InstallFlags["chatgptTunnel"], argument: string): InstallFlags["chatgptTunnel"] {
    if (current !== "reconcile") throw new ConfigError("Choose only one ChatGPT tunnel option");
    return argument === "--enable-chatgpt-tunnel" ? "enable" : "disable";
}

function parseFlags(arguments_: readonly string[]): InstallFlags {
    const flags: InstallFlags = {
        materializeOnly: false,
        rotateIngressSecret: false,
        chatgptTunnel: "reconcile"
    };
    for (const argument of arguments_) {
        if (argument.startsWith(`${APPROVE_COMMAND_CATALOGUE_FLAG}=`))
            flags.approveCommandCatalogue = argument.slice(APPROVE_COMMAND_CATALOGUE_FLAG.length + 1);
        else if (argument === "--materialize-only") flags.materializeOnly = true;
        else if (argument === "--rotate-ingress-secret") flags.rotateIngressSecret = true;
        else if (argument === "--enable-chatgpt-tunnel" || argument === "--disable-chatgpt-tunnel") {
            flags.chatgptTunnel = parseChatgptTunnelMode(flags.chatgptTunnel, argument);
        } else if (argument === "--check") {
            throw new ConfigError("autodev install --check is still owned by the installer check boundary; run scripts/install.sh --check");
        } else {
            throw new ConfigError(
                argument === "--restart"
                    ? "unsupported install option: --restart; normal installs restart services, use --materialize-only for a live session"
                    : `unsupported install option: ${argument}`
            );
        }
    }
    if (flags.materializeOnly && flags.chatgptTunnel !== "reconcile") throw new ConfigError("ChatGPT tunnel setup requires a normal install");
    if (flags.rotateIngressSecret && flags.chatgptTunnel === "disable")
        throw new ConfigError("Router ingress secret rotation cannot be combined with ChatGPT tunnel disable");
    return flags;
}

function runNodeModule(modulePath: string, arguments_: readonly string[], environment: NodeJS.ProcessEnv): void {
    try {
        runCheckedCommandSync(process.execPath, [modulePath, ...arguments_], {
            env: { ...process.env, ...environment },
            stdio: "inherit"
        });
    } catch (error) {
        throw new ConfigError(`${modulePath} failed: ${errorMessage(error)}`);
    }
}

/**
Typed normal-install coordinator; `autodev install --check` is owned by the typed install-check boundary.
*/
export async function runInstallCommand(arguments_: readonly string[], overrides: InstallCommandOptions = {}): Promise<number> {
    const flags = parseFlags(arguments_);
    const repositoryRoot = path.resolve(overrides.repositoryRoot ?? process.env.AUTODEV_REPO_ROOT ?? resolveRuntimeSourceRoot(import.meta.dirname));
    requireSupportedNodeRuntime(repositoryRoot);
    // The manifest closure is a property of the checkout's own sources: it
    // needs no network, no credential and no installation state to decide. So
    // it is decided before the install provisions a secret or installs a
    // dependency, rather than after the machine has already been changed.
    runtimeModules(repositoryRoot);
    const home = overrides.home ?? (process.env.HOME?.trim() || homedir());
    const codexHome = overrides.codexHome ?? (process.env.CODEX_HOME?.trim() || path.join(home, ".codex"));
    const environment = {
        AUTODEV_REPO_ROOT: repositoryRoot,
        CODEX_HOME: codexHome,
        HOME: home
    };
    if (flags.chatgptTunnel !== "disable") {
        await ensureIngressControlSecret(codexHome, {
            rotate: flags.rotateIngressSecret
        });
    }
    // Credentials belong only to the components that consume or provision them,
    // never ordinary package managers, materializers, or unrelated restarts.
    const isolatedSecrets = Object.fromEntries(
        ["OPENAI_ADMIN_KEY", CHATGPT_TUNNEL_API_KEY_ENV, "MINIMAX_API_KEY", "CONTEXT7_API_KEY", "GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY"].map((key) => [
            key,
            process.env[key]
        ])
    );
    for (const key of Object.keys(isolatedSecrets)) delete process.env[key];
    let projection: ReturnType<typeof createCodexMcpSource> | undefined;
    try {
        if (flags.chatgptTunnel === "disable") {
            runNodeModule(
                resolveRuntimeSourcePath(repositoryRoot, "platform/chatgpt-tunnel-install.ts"),
                ["disable", repositoryRoot, home, codexHome],
                environment
            );
            return 0;
        }
        projection = createCodexMcpSource(repositoryRoot);
        ensureBridgeRouterAuth(path.join(codexHome, ".env"));
        if (!flags.materializeOnly) {
            const missingSecrets = checkRequiredKeychainSecrets(REQUIRED_INSTALL_KEYCHAIN_SECRETS, process.env, overrides.keychainDeps);
            if (missingSecrets.length > 0) {
                throw new ConfigError(
                    `Missing required API key(s) in macOS Keychain: ${missingSecrets.join(", ")}. Store them in your login Keychain before running install.`
                );
            }
            const dependencyOptions = resolveDependencyOptions(process.env);
            if (
                installCocoIndex(dependencyOptions) !== 0 ||
                installCodeGraphContext(dependencyOptions) !== 0 ||
                installPythonLanguageServer(dependencyOptions) !== 0 ||
                installAntigravity(dependencyOptions, undefined, {
                    ...process.env,
                    HOME: home,
                    CODEX_HOME: codexHome
                }) !== 0 ||
                installGitHubMcpServer(dependencyOptions) !== 0
            )
                return 1;
        }
        materializeInstallation({
            repositoryRoot,
            home,
            codexHome,
            materializeOnly: flags.materializeOnly,
            codexMcpSource: projection.source,
            approvedCommandCatalogue: flags.approveCommandCatalogue
        });
        if (flags.materializeOnly) {
            writeErrorLine("Materialized AutoDev integration without restarting services.");
        } else {
            await activateMaterializedInstallation({ repositoryRoot, home, codexHome });
            runNodeModule(
                resolveRuntimeSourcePath(repositoryRoot, "platform/chatgpt-tunnel-install.ts"),
                [flags.chatgptTunnel, repositoryRoot, home, codexHome],
                {
                    ...environment,
                    OPENAI_ADMIN_KEY: isolatedSecrets.OPENAI_ADMIN_KEY,
                    [CHATGPT_TUNNEL_API_KEY_ENV]: isolatedSecrets[CHATGPT_TUNNEL_API_KEY_ENV]
                }
            );
        }
        return 0;
    } finally {
        if (projection) rmSync(projection.root, { recursive: true, force: true });
        for (const [key, value] of Object.entries(isolatedSecrets)) {
            if (value !== undefined) process.env[key] = value;
        }
    }
}

export interface InstallationPaths {
    readonly repositoryRoot: string;
    readonly home: string;
    readonly codexHome: string;
}

/**
Put a materialized installation into service: reconcile the gateway from the
materialized release, restart the managed services, and qualify the live
gateway and browser integration. A normal install runs this right after
materializing; a materialize-only install leaves it to whoever activates the
installation later (the Commands broker, after a `run_script` install).
*/
export async function activateMaterializedInstallation(paths: InstallationPaths): Promise<void> {
    const { repositoryRoot, home, codexHome } = paths;
    const environment = { AUTODEV_REPO_ROOT: repositoryRoot, CODEX_HOME: codexHome, HOME: home };
    // Reconcile using the materialized release, not the editable checkout:
    // its isolated orchestration IPC, gateway and vendor launcher must all
    // qualify the same installed Runtime and dependency generation.
    // The gateway is mandatory independently of the optional tunnel.
    runNodeModule(installedServiceRunner(paths, "cli/mcp-gateway-service.ts"), ["reconcile", repositoryRoot, home, codexHome], environment);
    // Discovery uses an isolated coordinator, not the real Router.
    // Qualify the live admitted backend after service reconciliation and
    // before treating the installation as operational.
    runNodeModule(resolveRuntimeSourcePath(repositoryRoot, "platform/service-restart.ts"), [], environment);
    await requireGatewayXacpxReady(codexHome, home);
    await reportChatgptBrowserBridgeReadiness(home);
}

/**
Validate the machine-level browser integration automatic `/goal` enrollment
relies on. Incompatible components fail the install; a closed Chrome only
warns, because the gateway re-checks at every `/goal` and fails it closed with
the same guidance. Existing enrollments are never touched here.
*/
async function reportChatgptBrowserBridgeReadiness(home: string): Promise<void> {
    const readiness = await checkChatgptBrowserBridgeReadiness();
    if (readiness.state === "incompatible") {
        throw new ConfigError(
            `OpenCLI Browser Bridge integration is incompatible: ${readiness.detail} ${qualifiedBrowserBridgeRemediation(home, readiness.cause)}`
        );
    }
    const line = `OpenCLI Browser Bridge integration: ${readiness.state} (${readiness.detail})`;
    if (readiness.state === "not_connected") writeErrorLine(`Warning: ${line}`);
    else writeErrorLine(line);
}

/**
The operator's way out of an unqualified bridge. The install fails closed, so
the refusal has to name the route that qualifies it, and each cause has its
own route: the extension is built from the pinned upstream source and loaded
unpacked in the operator's Chrome, an ambiguous profile has to be narrowed to
one, and a package that cannot load is a dependency problem.
*/
export function qualifiedBrowserBridgeRemediation(home: string, cause: OpencliBrowserBridgeIncompatibility): string {
    if (cause === "bridge_module")
        return "Install the Runtime's pinned dependencies in the AutoDev checkout (pnpm install), then run the install again.";
    if (cause === "ambiguous_profile") return "Keep the OpenCLI Browser Bridge enabled in exactly one Chrome profile, then run the install again.";
    const releaseRoot = path.join(autodevHome(process.env, home), "browser-bridge");
    return `Build the qualified extension with "pnpm run opencli:bridge:build" and load the extension directory it publishes under ${releaseRoot} as an unpacked extension (chrome://extensions) in place of the stock OpenCLI extension, then run the install again.`;
}
