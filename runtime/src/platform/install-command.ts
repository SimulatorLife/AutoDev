import { rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { runCheckedCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { ConfigError } from "@simulatorlife/autodev-runtime/config";
import { autodevHome } from "@simulatorlife/autodev-runtime/shared/autodev-home";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import type { KeychainDependencies } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourcePath, resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { z } from "incur";

import { requireSupportedNodeRuntime } from "../config/node-runtime.ts";
import { checkChatgptBrowserBridgeReadiness } from "../mcp/chatgpt-browser-turns.ts";
import type { OpencliBrowserBridgeIncompatibility } from "../shared/opencli-bridge-readiness.ts";
import { CHATGPT_TUNNEL_API_KEY_ENV, type ChatgptTunnelMode } from "./chatgpt-tunnel-install.ts";
import { createCodexMcpSource } from "./codex-mcp-source.ts";
import { installCommandCatalogue } from "./command-catalogue-install.ts";
import {
    installAntigravity,
    installCocoIndex,
    installGitHubMcpServer,
    installPlaywrightChromium,
    installUv,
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
import { assertRouterCanBeHandedOver } from "./router-handover-preflight.ts";

export interface InstallCommandOverrides {
    readonly repositoryRoot?: string;
    readonly home?: string;
    readonly codexHome?: string;
    readonly keychainDeps?: KeychainDependencies;
}

/**
Canonical options accepted by the Incur installer command. Defaults,
mutually-exclusive tunnel choices, and cross-option validation belong here so
the CLI cannot drift from the execution contract.
*/
export const installCommandOptionsSchema = z
    .strictObject({
        check: z.boolean().default(false),
        materializeOnly: z.boolean().default(false),
        rotateIngressSecret: z.boolean().default(false),
        enableChatgptTunnel: z.boolean().default(false),
        disableChatgptTunnel: z.boolean().default(false)
    })
    .superRefine((options, context) => {
        if (options.enableChatgptTunnel && options.disableChatgptTunnel) {
            context.addIssue({
                code: "custom",
                message: "Choose only one ChatGPT tunnel option",
                path: ["disableChatgptTunnel"]
            });
        }
        if (
            options.check &&
            (options.materializeOnly || options.rotateIngressSecret || options.enableChatgptTunnel || options.disableChatgptTunnel)
        ) {
            context.addIssue({
                code: "custom",
                message: "The install check cannot be combined with installation options",
                path: ["check"]
            });
        }
        if (options.materializeOnly && (options.enableChatgptTunnel || options.disableChatgptTunnel)) {
            context.addIssue({
                code: "custom",
                message: "ChatGPT tunnel setup requires a normal install",
                path: ["materializeOnly"]
            });
        }
        if (options.rotateIngressSecret && options.disableChatgptTunnel) {
            context.addIssue({
                code: "custom",
                message: "Router ingress secret rotation cannot be combined with ChatGPT tunnel disable",
                path: ["rotateIngressSecret"]
            });
        }
    });

export type InstallCommandCliOptions = z.output<typeof installCommandOptionsSchema>;
export type InstallCommandOptions = Omit<InstallCommandCliOptions, "check">;

interface InstallFlags {
    materializeOnly: boolean;
    rotateIngressSecret: boolean;
    chatgptTunnel: ChatgptTunnelMode;
}

function installFlags(options: InstallCommandOptions): InstallFlags {
    const { materializeOnly, rotateIngressSecret, enableChatgptTunnel, disableChatgptTunnel } = options;
    return {
        materializeOnly,
        rotateIngressSecret,
        chatgptTunnel: enableChatgptTunnel ? "enable" : disableChatgptTunnel ? "disable" : "reconcile"
    };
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
Coordinates the install side effects after the Incur command has parsed and
validated the canonical options.
*/
export async function runInstallCommand(options: InstallCommandOptions, overrides: InstallCommandOverrides = {}): Promise<number> {
    const flags = installFlags(options);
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
        // Nothing has changed yet, so a Router that cannot be handed over
        // refuses here and leaves the serving installation whole.
        if (!flags.materializeOnly) await assertRouterCanBeHandedOver(repositoryRoot, codexHome);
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
                (await installUv()) !== 0 ||
                installCocoIndex(dependencyOptions) !== 0 ||
                (await installAntigravity(dependencyOptions, undefined, {
                    ...process.env,
                    HOME: home,
                    CODEX_HOME: codexHome
                })) !== 0 ||
                (await installGitHubMcpServer(dependencyOptions)) !== 0 ||
                installPlaywrightChromium(dependencyOptions) !== 0
            )
                return 1;
        }
        materializeInstallation({
            repositoryRoot,
            home,
            codexHome,
            materializeOnly: flags.materializeOnly,
            codexMcpSource: projection.source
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
    // Reconcile only a complete set of known entry points. Resolving the installed
    // source link alone does not prove either runner file exists. A predictable
    // missing runner must not publish the catalogue and revoke existing grants.
    const commandsRunner = installedServiceRunner(paths, "cli/commands-service.ts");
    const gatewayRunner = installedServiceRunner(paths, "cli/mcp-gateway-service.ts");
    if (path.dirname(commandsRunner) !== path.dirname(gatewayRunner)) {
        throw new ConfigError("The installed Runtime generation changed during activation preflight");
    }
    const restartRunner = resolveRuntimeSourcePath(repositoryRoot, "cli/service-restart.ts");
    for (const runner of [commandsRunner, gatewayRunner, restartRunner]) {
        if (!statSync(runner).isFile()) throw new ConfigError(`Invalid activation runner: ${runner}`);
    }
    // The checkout's command catalogue goes live with the services that serve
    // it: the AutoDev home for provider sessions, the Codex home for the
    // gateway, whose reconcile below reviews the installed revision.
    installCommandCatalogue(repositoryRoot, [codexHome, autodevHome(process.env, home)]);
    // The Runtime Commands service owns command execution. Its host is
    // reconciled before the gateway, whose clients reach the service's
    // authenticated socket: a gateway that starts before its command owner
    // serves would admit work nobody can run. The reconcile runs from the
    // materialized release, like the gateway's below, so the job it publishes
    // and the generation it names are the installed ones.
    runNodeModule(commandsRunner, ["reconcile", repositoryRoot, home, codexHome], environment);
    // Reconcile using the materialized release, not the editable checkout:
    // its isolated orchestration IPC, gateway and vendor launcher must all
    // qualify the same installed Runtime and dependency generation.
    // The gateway is mandatory independently of the optional tunnel.
    runNodeModule(gatewayRunner, ["reconcile", repositoryRoot, home, codexHome], environment);
    // Discovery uses an isolated coordinator, not the real Router.
    // Qualify the live admitted backend after service reconciliation and
    // before treating the installation as operational.
    runNodeModule(restartRunner, [], environment);
    await requireGatewayXacpxReady(codexHome, home);
    await reportChatgptBrowserBridgeReadiness(home);
    // The previous gateway and Commands generations can share the goal files
    // throughout reconciliation. Only after both committed services qualify
    // may the installed generation publish the richer private goal wire format.
    runNodeModule(gatewayRunner, ["activate-goal-history", repositoryRoot, home, codexHome], environment);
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
