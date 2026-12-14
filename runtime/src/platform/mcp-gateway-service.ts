/**
The shared AutoDev MCP gateway service.

One LaunchAgent (`com.codex.autodev-mcp-gateway`) runs the backend pool and
Supergateway on loopback, serving one authenticated Streamable HTTP surface
at `http://127.0.0.1:<port>/chatgpt/mcp` for every published agent role: each
call runs as the role its ChatGPT conversation is bound to. The
installer always reconciles it; it does not depend on the optional ChatGPT
tunnel, which is only one client of it. Disabling or losing the tunnel never
touches this service.

The gateway's bearer key lives at the service directory's root and survives
reconfiguration, so clients that hold the header file keep working across
regenerations.
*/
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import { runCheckedCommandSync, runCommandSync } from "@simulatorlife/autodev-runtime/shared/subprocess";
import { z } from "zod";

import {
    CANONICAL_CHATGPT_POLICY_RELATIVE,
    CANONICAL_EXECUTION_CONTRACT_RELATIVE,
    CHATGPT_SURFACE_NAME,
    CHATGPT_SURFACE_PATH,
    chatgptGrantsSchema,
    chatgptRoleEnvironment,
    type ChatgptRoleSurface,
    type ChatgptSupergatewayConfig,
    chatgptSupergatewayEnvironment,
    DEFAULT_CHATGPT_MCP_PORT,
    DEFAULT_CHATGPT_ROLE,
    DEFAULT_CHATGPT_SESSION_TIMEOUT_MS,
    isApprovedHeaderTemplates,
    isApprovedRemoteUrl,
    localPoolServerKey,
    localSurfaceName,
    parseRulesyncExternalMcpPermissions,
    qualifiedToolNames,
    renderChatgptBackendPoolConfig,
    renderChatgptSupergatewayConfig,
    requiredRemoteSecretNames,
    resolveChatgptRole,
    supergatewayConfigSchema,
    validateChatgptWorkspace
} from "../config/render-chatgpt-supergateway.ts";
import { describeMcpBackendStartupFailure } from "../mcp/backend-startup-diagnostics.ts";
import {
    CHATGPT_MCP_POOL_PORT_ENV,
    CHATGPT_MCP_POOL_TOKEN_ENV,
    type ChatgptBackendPoolConfig,
    chatgptBackendPoolConfigSchema,
    type ChatgptBackendPoolHandle,
    startChatgptBackendPool
} from "../mcp/chatgpt-backend-pool.ts";
import { createOpenCliChatgptTabDriver } from "../mcp/chatgpt-browser-turns.ts";
import { externalMcpBackend, hasExternalMcpProfile } from "../mcp/chatgpt-filesystem-sandbox.ts";
import { createChatgptSessionObserver } from "../mcp/chatgpt-session-observation.ts";
import { verifyLiveMcpInventory } from "../mcp/chatgpt-supergateway-probe.ts";
import { CommandScheduler } from "../mcp/command-scheduler.ts";
import { readBridgeMcpCatalogue } from "../mcp/filesystem-server.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../mcp/gateway-admission.ts";
import { mcpRuntimeServersFromGateway, publishedGatewayCallObservations, readMcpGatewayObservations } from "../mcp/gateway-observations.ts";
import { requiredLaunchSecretNames } from "../mcp/launcher.ts";
import { listPaginatedMcpTools } from "../mcp/tool-discovery.ts";
import { WORKSPACE_CONTROL_SERVER } from "../mcp/workspace-control.ts";
import { didWaitForProbe } from "../shared/bounded-wait.ts";
import { resolveCommandOnPath, runtimeBinDirectory } from "../shared/executables.ts";
import { declaredRoleNames, roleContract } from "../shared/execution-contract.ts";
import { localAdmissionPaths, mcpGatewayDirectory, mcpGatewayLogsDirectory, readLocalAdmission } from "../shared/local-admission.ts";
import { resolveRemoteMcpHeaders } from "../shared/mcp-headers.ts";
import { NATIVE_SESSION_EVENTS_PATH } from "../shared/native-session-observation.ts";
import { ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { postRuntimeObservation } from "../shared/runtime-observation.ts";
import { AUTODEV_DISABLE_KEYCHAIN_ENV, readRuntimeSecret, resolveManagedSecret } from "../shared/runtime-secrets.ts";
import { compareStrings } from "../shared/sorting.ts";
import { MCP_SERVER_AUTODEV, MCP_SERVER_COMMANDS, MCP_SERVER_FILESYSTEM, MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import type { XacpxDiscoveryProbe } from "../shared/xacpx-discovery.ts";
import { probeEmptyXacpxPeerList } from "../shared/xacpx-peer-listing.ts";
import { acquireCodeGraphReadLease, createAdmittedCodeGraphEnsurer } from "./code-graph-ensure.ts";
import { approvedCommandCataloguePath, installedCommandCatalogueDigest } from "./command-catalogue-approval.ts";
import { httpHealthProbe } from "./health-probe.ts";
import { doesLaunchAgentMatch, type LaunchAgentValues, renderLaunchAgent, resolveLaunchAgentValues } from "./macos/launchagent.ts";
import { LaunchdClient, launchdJobPid } from "./macos/launchd.ts";
import {
    availableGrantSelection,
    canReuseReviewedPolicy,
    computePolicyDigest,
    missingRequiredTools,
    missingRequiredXacpxTools,
    previousGrantSelection,
    REQUIRED_XACPX_PEER_TOOLS,
    unavailableServers,
    unavailableServersMessage
} from "./mcp-gateway-policy-review.ts";
import {
    defaultGatewayReplacementDrainDependencies,
    drainGatewayForReplacement,
    type GatewayReplacementDrainOutcome,
    gatewayReplacementStatusFile,
    serveGatewayReplacementDrain
} from "./mcp-gateway-replacement.ts";
import { RUNTIME_SOURCE_LINK } from "./runtime-source-generation.ts";
import { sleep } from "./sleep.ts";
import { inspectManagedToolchain } from "./toolchain-preflight.ts";

export const MCP_GATEWAY_LABEL = "com.codex.autodev-mcp-gateway";
export const MCP_GATEWAY_WORKSPACE_ENV = "AUTODEV_MCP_GATEWAY_WORKSPACE";
export const MCP_GATEWAY_PORT_ENV = "AUTODEV_MCP_GATEWAY_PORT";
// The primary role: it owns the gateway's delegation coordinator.
export const MCP_GATEWAY_ROLE_ENV = "AUTODEV_MCP_GATEWAY_ROLE";
// Comma-separated additional roles the gateway's one surface serves.
export const MCP_GATEWAY_ROLES_ENV = "AUTODEV_MCP_GATEWAY_ROLES";
export const MCP_GATEWAY_POLICY_FILE_ENV = "AUTODEV_MCP_GATEWAY_POLICY_FILE";

/**
The immutable Runtime source generation executing gateway reconciliation.
*/
const GATEWAY_RUNTIME_SOURCE = realpathSync(path.resolve(import.meta.dirname, ".."));
const REQUIRED_DISCOVERY_SERVERS = new Set<string>([MCP_SERVER_AUTODEV, MCP_SERVER_COMMANDS, MCP_SERVER_XACPX]);

/**
The shapes the service's readiness probe reads: a whitespace-separated
listener list and the pid a launchd job reports.
*/
const LISTENER_SEPARATOR_PATTERN = /\s+/u;
const LAUNCHD_PID_PATTERN = /^\s*pid = (\d+)$/mu;

export interface ServicePaths {
    repositoryRoot: string;
    home: string;
    codexHome: string;
}

const gatewayStateSchema = z
    .object({
        version: z.literal(1),
        workspace: z.string().refine(path.isAbsolute),
        role: z.string().min(1),
        // Every role the gateway publishes a surface for, primary role first.
        roles: z.array(z.string().min(1)).min(1),
        policyFile: z.string().refine(path.isAbsolute),
        policyDigest: z.string().regex(/^[a-f0-9]{64}$/u),
        reviewed: chatgptGrantsSchema,
        grants: chatgptGrantsSchema,
        // Operator selection is distinct from the currently available grants.
        // Absence means the published role follows its reviewed surface.
        grantSelection: chatgptGrantsSchema.optional(),
        generation: z.string().regex(/^generation-[a-zA-Z0-9_-]+$/u),
        mcpPort: z.number().int().min(1024).max(65_535),
        node: z.string().refine(path.isAbsolute),
        supergateway: z.string().refine(path.isAbsolute),
        servicePath: z.string().min(1)
    })
    .strict();
export type McpGatewayState = z.infer<typeof gatewayStateSchema>;

/**
An operator's reconfiguration of the published surfaces. An empty `grants`
record restores the reviewed grants.
*/
export const mcpGatewayConfigSchema = z
    .object({
        workspace: z.string().min(1),
        role: z.string().min(1).optional(),
        roles: z.array(z.string().min(1)).min(1).optional(),
        grants: chatgptGrantsSchema
    })
    .strict();
export type McpGatewayConfig = z.infer<typeof mcpGatewayConfigSchema>;

// ---------------------------------------------------------------------------
// Private files shared by the gateway and its clients.
// ---------------------------------------------------------------------------

/**
The process environment a service subprocess may inherit: locale, paths and
the Keychain overrides, never a credential.
*/
export function dependencyEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const keys = [
        "HOME",
        "PATH",
        "USER",
        "LOGNAME",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "PNPM_HOME",
        "HOMEBREW_PREFIX",
        "HOMEBREW_CELLAR",
        "HOMEBREW_REPOSITORY",
        "AUTODEV_DISABLE_KEYCHAIN",
        "AUTODEV_KEYCHAIN_FILE"
    ];
    return Object.fromEntries(keys.flatMap((key) => (environment[key] === undefined ? [] : [[key, environment[key]]])));
}

export { ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";

export function generationPath(directory: string, generation: string): string {
    const target = path.join(directory, generation);
    const stat = lstatSync(target);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))
        throw new Error("Invalid private service generation directory");
    return target;
}

const installLockOwnerSchema = z.strictObject({
    pid: z.number().int().positive().max(2_147_483_647),
    createdAt: z.iso.datetime()
});

function installLockBlockReason(lock: string): string {
    try {
        const stat = lstatSync(lock);
        if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))
            return "lock is not a private owned directory";
        const raw = privateRead(path.join(lock, "owner.json"));
        if (!raw) return "lock has no recorded owner";
        const owner = installLockOwnerSchema.parse(JSON.parse(raw));
        try {
            process.kill(owner.pid, 0);
            return `recorded PID ${owner.pid} is live (lock created ${owner.createdAt})`;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") return `recorded PID ${owner.pid} is gone (lock created ${owner.createdAt})`;
            return `cannot verify recorded PID ${owner.pid}`;
        }
    } catch {
        return "lock ownership cannot be verified";
    }
}

/**
Hold a service's install lock for the duration of `fn`. Record the owner
for diagnosis, not automatic takeover: a dead installer can leave children
or a staged service mutation behind.
*/
export async function withInstallLock<T>(directory: string, function_: () => Promise<T>): Promise<T> {
    const lock = path.join(directory, "install.lock");
    try {
        mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        throw new Error(
            `${directory} install is locked: ${installLockBlockReason(lock)}. Verify all installer processes and staged service state before removing install.lock.`,
            { cause: error }
        );
    }
    const identity = lstatSync(lock);
    try {
        privateWrite(
            path.join(lock, "owner.json"),
            JSON.stringify({
                pid: process.pid,
                createdAt: new Date().toISOString()
            }) + "\n"
        );
        return await function_();
    } finally {
        const current = lstatSync(lock, { throwIfNoEntry: false });
        // A replacement lock must never be removed by the old owner.
        if (current?.dev === identity.dev && current.ino === identity.ino) rmSync(lock, { recursive: true, force: true });
    }
}

/**
The gateway's bearer key and the matching `Authorization` header file that
clients (the tunnel, local providers) present.
*/
export function mcpGatewayAuthPaths(codexHome: string): {
    keyFile: string;
    headerFile: string;
} {
    const directory = mcpGatewayDirectory(codexHome);
    return {
        keyFile: path.join(directory, "supergateway.key"),
        headerFile: path.join(directory, "supergateway-auth.header")
    };
}

function ensureGatewayAuth(codexHome: string): {
    keyFile: string;
    headerFile: string;
} {
    const files = mcpGatewayAuthPaths(codexHome);
    const key = privateRead(files.keyFile);
    if (key && privateRead(files.headerFile) === `Bearer ${key}`) return files;
    const token = key || randomBytes(32).toString("hex");
    privateWrite(files.keyFile, token + "\n");
    privateWrite(files.headerFile, `Bearer ${token}\n`);
    return files;
}

function isGatewayAuthValid(codexHome: string): boolean {
    const files = mcpGatewayAuthPaths(codexHome);
    const key = privateRead(files.keyFile);
    return Boolean(key) && privateRead(files.headerFile) === `Bearer ${key}`;
}

/**
Supergateway's bin shim from the Runtime dependency tree that `sourceRoot`
(a Runtime source tree) resolves through; the Runtime package manifest owns
its version. The installer passes the installed tree, `$CODEX_HOME/src`, so
the service runs the protected closure and never the editable checkout.
Never install or resolve a second dependency tree at service startup.
*/
export function resolveSupergateway(sourceRoot: string): string {
    const binDirectory = runtimeBinDirectory("supergateway", sourceRoot);
    const executable = binDirectory ? path.join(binDirectory, "supergateway") : null;
    if (!executable || !resolveCommandOnPath(executable)) throw new Error("Supergateway is not in the Runtime dependency tree; reinstall AutoDev");
    return executable;
}

/**
The mutable `$CODEX_HOME/src` link to the currently published Runtime
generation. Use the executing generation when pinning candidate processes.
*/
export function installedRuntimeSource(paths: ServicePaths): string {
    return path.join(paths.codexHome, RUNTIME_SOURCE_LINK);
}

/**
A service entry point in the resolved installed Runtime generation. The
LaunchAgent names the generation, not the `src` link, so installing a new
Runtime changes the job definition and reconciliation restarts the service
instead of leaving it running superseded code. The path is relative to the
installed Runtime's source root.
*/
export function installedServiceRunner(paths: ServicePaths, relativePath: string): string {
    return path.join(realpathSync(installedRuntimeSource(paths)), relativePath);
}

/**
A loopback service port from its environment override or persisted value.
*/
export function servicePort(value: string | number | undefined, fallback: number, name: string): number {
    const raw = value === undefined ? "" : String(value).trim();
    const port = raw ? Number(raw) : fallback;
    if (!Number.isSafeInteger(port) || port < 1024 || port > 65_535) throw new Error(`${name} must be an integer from 1024 to 65535`);
    return port;
}

/**
The search path a service runs with: its own binaries first, then the
standard system locations.
*/
export function serviceSearchPath(home: string, binaries: readonly string[]): string {
    return [
        ...binaries.map((binary) => path.dirname(binary)),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        path.join(home, ".local/bin"),
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin"
    ].join(":");
}

// ---------------------------------------------------------------------------
// Role surfaces and reviewed policy.
// ---------------------------------------------------------------------------

/**
Parse an operator's comma-separated role list.
*/
export function parsePublishedRoles(raw: string | undefined): string[] | undefined {
    const roles = (raw ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    return roles.length > 0 ? roles : undefined;
}

/**
Resolve the roles the gateway publishes.

The primary role comes first: it owns the gateway's own delegation
coordinator. Every published role carries its own coordinator on its
surface, so the order only fixes which role the shared environment names.
*/
export function resolvePublishedRoles(primary: string, requested: string[] | undefined): string[] {
    const roles: string[] = [];
    for (const candidate of [primary, ...(requested ?? [])]) {
        const role = resolveChatgptRole(candidate);
        if (!roles.includes(role)) roles.push(role);
    }
    return roles;
}

// The local gateway URL of the one surface ChatGPT reaches for every role.
export function mcpGatewaySurfaceUrl(mcpPort: number): string {
    return `http://127.0.0.1:${mcpPort}${CHATGPT_SURFACE_PATH}/mcp`;
}

function canonicalPolicyPath(paths: ServicePaths): string {
    return path.join(paths.repositoryRoot, CANONICAL_CHATGPT_POLICY_RELATIVE);
}

export function readCanonicalPolicyRaw(paths: ServicePaths): string {
    return readFileSync(canonicalPolicyPath(paths), "utf8");
}

export function readCanonicalContractRaw(paths: ServicePaths): string {
    try {
        return readFileSync(path.join(paths.repositoryRoot, CANONICAL_EXECUTION_CONTRACT_RELATIVE), "utf8");
    } catch {
        return "";
    }
}

function staticRoleFallbackReviewed(paths: ServicePaths, role: string): Record<string, string[]> {
    const parsed = parseRulesyncExternalMcpPermissions(readCanonicalPolicyRaw(paths));
    const contract = roleContract(role);
    const roleTools = (contract.mcpTools ?? {}) as Record<string, string[]>;
    const entries: Array<[string, string[]]> = [];
    for (const server of contract.mcp) {
        const denied = parsed.deniedTools[server];
        const explicit = roleTools[server] ?? parsed.allowedTools[server];
        if (!explicit?.length) continue;
        const filtered = denied ? explicit.filter((tool) => !denied.has(tool)) : explicit;
        if (filtered.length > 0) entries.push([server, filtered]);
    }
    return entries.length > 0 ? chatgptGrantsSchema.parse(Object.fromEntries(entries)) : {};
}

/**
The gateway's published surfaces as the Control API reports them: the
installed state when there is one, otherwise the primary role's static
reviewed policy.
*/
export function mcpGatewaySurfaceStatus(
    paths: ServicePaths,
    state: McpGatewayState | undefined
): {
    role: string;
    roles: string[];
    availableRoles: string[];
    workspace: string | null;
    reviewed: Record<string, string[]>;
    grants: Record<string, string[]>;
} {
    const role = resolveChatgptRole(state?.role);
    const reviewed = state?.reviewed ?? staticRoleFallbackReviewed(paths, role);
    return {
        role,
        roles: state?.roles ?? [role],
        availableRoles: declaredRoleNames(),
        workspace: state?.workspace ?? null,
        reviewed,
        grants: state?.grants ?? reviewed
    };
}

/**
The secrets a catalogue server needs before it can be offered: a remote
server's bearer and header templates, or a local server's launch secrets.
*/
function requiredSecretNames(server: string, descriptor: Record<string, unknown>): readonly string[] {
    return descriptor.url === undefined ? requiredLaunchSecretNames(server) : requiredRemoteSecretNames(descriptor);
}

function secretAvailability(
    catalogue: Record<string, Record<string, unknown>>,
    hasSecret: (name: string, currentEnvironment: NodeJS.ProcessEnv) => boolean,
    environment: NodeJS.ProcessEnv
): Record<string, boolean> {
    const names = new Set<string>();
    for (const [server, descriptor] of Object.entries(catalogue)) {
        for (const secretName of requiredSecretNames(server, descriptor)) names.add(secretName);
    }
    return Object.fromEntries([...names].sort(compareStrings).map((name) => [name, hasSecret(name, environment)]));
}

type ServiceLaunchd = Pick<LaunchdClient, "isLoaded" | "bootout" | "disable" | "enable" | "bootstrap" | "print">;

export interface McpGatewayDependencies {
    platform: NodeJS.Platform;
    launchd(): ServiceLaunchd;
    supergateway(sourceRoot: string): string;
    backend: typeof externalMcpBackend;
    hasSecret?(name: string, environment: NodeJS.ProcessEnv): boolean;
    // The approved command catalogue digest installed in a Runtime home.
    commandCatalogue?(runtimeHome: string): string | null;
    discoverTools?(
        server: string,
        descriptor: Record<string, unknown>,
        paths: ServicePaths,
        workspace: string,
        node: string,
        gatewayEnvironment: Record<string, string>,
        environment: NodeJS.ProcessEnv
    ): Promise<string[]>;
    // The isolated XACPX coordinator the catalogue discovery runs against. The
    // platform layer may not depend on the XACPX layer, so the composition root
    // injects the probe that starts one.
    discoveryProbe?: XacpxDiscoveryProbe;
    launchValues(paths: ServicePaths): LaunchAgentValues;
    // Whether a LaunchAgent's own process owns and serves `port`.
    ready(job: ServiceLaunchd, label: string, port: number): Promise<boolean>;
    /**
  Probe actual published tools, not just the HTTP readiness endpoint.
  */
    verifyPublishedInventory?(config: ChatgptSupergatewayConfig, key: string): Promise<void>;
    portFree(port: number): boolean;
    /**
  Hold the running gateway (launchd `pid`) out of new command launches until
  the commands it runs have settled, so stopping it cancels none.
  */
    drainCommands(pid: number, codexHome: string): Promise<GatewayReplacementDrainOutcome>;
    wait: typeof didWaitForProbe;
    run(command: string, arguments_: string[], options: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number }): void;
}

function createRemoteMcpTransport(
    server: string,
    descriptor: Record<string, unknown>,
    environment: NodeJS.ProcessEnv
): StreamableHTTPClientTransport {
    return new StreamableHTTPClientTransport(new URL(String(descriptor.url)), {
        requestInit: {
            headers: resolveRemoteMcpHeaders(
                {
                    url: String(descriptor.url),
                    ...(typeof descriptor.bearer_token_env_var === "string" && {
                        bearer_token_env_var: descriptor.bearer_token_env_var
                    }),
                    ...(descriptor.http_headers !== null &&
                        typeof descriptor.http_headers === "object" &&
                        !Array.isArray(descriptor.http_headers) && {
                            http_headers: descriptor.http_headers as Record<string, string>
                        })
                },
                server,
                environment
            )
        }
    });
}

const DISCOVERY_STDERR_TAIL_CHARS = 2000;

/**
The rendered Supergateway configuration file of a gateway generation.
*/
const SUPERGATEWAY_CONFIG_FILE = "supergateway.json";

/**
The rendered backend pool configuration file of a gateway generation.
*/
const BACKEND_POOL_CONFIG_FILE = "backend-pool.json";

function discoverServerTools(
    server: string,
    descriptor: Record<string, unknown>,
    paths: ServicePaths,
    workspace: string,
    node: string,
    gatewayEnvironment: Record<string, string>,
    environment: NodeJS.ProcessEnv,
    backendResolver: typeof externalMcpBackend,
    role: string,
    discoveryProbe: XacpxDiscoveryProbe | undefined
): Promise<string[]> {
    const discover = async (discoveryEnvironment: Record<string, string>): Promise<string[]> => {
        const isReadOnly = roleContract(role).readOnly === true;
        const client = new Client({
            name: "autodev-mcp-gateway-policy-discovery",
            version: "1.0.0"
        });
        const transport =
            descriptor.url === undefined
                ? (() => {
                      const backend = backendResolver(server, paths.repositoryRoot, workspace, node, paths.home, paths.codexHome, {
                          role,
                          readOnly: isReadOnly,
                          runtimeSource: GATEWAY_RUNTIME_SOURCE
                      });
                      return new StdioClientTransport({
                          command: backend.command,
                          args: backend.args,
                          cwd: workspace,
                          env:
                              server === MCP_SERVER_FILESYSTEM
                                  ? {
                                        HOME: workspace,
                                        PATH: "/usr/bin:/bin",
                                        LANG: "en_US.UTF-8"
                                    }
                                  : {
                                        ...discoveryEnvironment,
                                        ...(server === MCP_SERVER_AUTODEV && { AUTODEV_INTERNAL_REPO_ROOT: paths.repositoryRoot })
                                    },
                          stderr: "pipe"
                      });
                  })()
                : createRemoteMcpTransport(server, descriptor, environment);
        // The backend's own last words, bounded, so a backend that exits
        // during discovery is reported by name and cause rather than as a
        // bare "Connection closed".
        let stderrTail = "";
        if (transport instanceof StdioClientTransport) {
            transport.stderr?.on("data", (chunk: Buffer) => {
                stderrTail = (stderrTail + chunk.toString("utf8")).slice(-DISCOVERY_STDERR_TAIL_CHARS);
            });
        }
        try {
            await client.connect(transport, { timeout: 20_000 });
            const discovered: string[] = [];
            await listPaginatedMcpTools(client, (tool) => {
                if (!isReadOnly || server === MCP_SERVER_FILESYSTEM || tool.annotations?.readOnlyHint === true) {
                    discovered.push(tool.name);
                }
            });
            const uniqueTools = [...new Set(discovered)];
            // Verify actual backend peer capability on real XACPX discovery rather
            // than trusting static tool advertising alone.
            if (server === MCP_SERVER_XACPX && descriptor.url === undefined && REQUIRED_XACPX_PEER_TOOLS.some((tool) => uniqueTools.includes(tool))) {
                const peerStatus = await probeEmptyXacpxPeerList(client, 20_000);
                if (peerStatus !== "ok") {
                    throw new Error(
                        `MCP gateway (${role}): isolated XACPX peer_list readiness failed (${peerStatus}); the backend advertises peer tools but did not qualify the canonical peer RPC. No gateway generation changes applied.`
                    );
                }
            }
            return uniqueTools;
        } catch (error) {
            // AutoDev imports the entire operation registry at startup. Do not
            // expose raw stderr from it (or an upstream MCP response) in install logs.
            if (server === MCP_SERVER_AUTODEV) {
                throw new Error(
                    `MCP gateway (${role}): tool discovery for ${server} failed; ${describeMcpBackendStartupFailure(stderrTail + "\n" + errorMessage(error))}`,
                    { cause: error }
                );
            }
            const detail = stderrTail.trim();
            throw new Error(
                `MCP gateway (${role}): tool discovery for ${server} failed: ${errorMessage(error)}${detail ? `\n${server} stderr (last ${DISCOVERY_STDERR_TAIL_CHARS} characters):\n${detail}` : ""}`,
                {
                    cause: error
                }
            );
        } finally {
            await Promise.allSettled([client.close(), transport.close()]);
        }
    };
    if (server !== MCP_SERVER_XACPX || descriptor.url !== undefined) return discover(gatewayEnvironment);
    // The XACPX backend is discovered against an isolated coordinator, never
    // against the live Router. The platform layer may not depend on the XACPX
    // layer, so the composition root injects the probe that starts one.
    if (!discoveryProbe)
        throw new Error(`MCP gateway (${role}): XACPX discovery needs the isolated coordinator probe, which the composition root must supply.`);
    return discoveryProbe(workspace, paths.repositoryRoot, gatewayEnvironment, discover);
}

const reviewedCacheEntrySchema = z
    .object({
        policyFile: z.string().refine(path.isAbsolute),
        policyDigest: z.string().regex(/^[a-f0-9]{64}$/u),
        reviewed: chatgptGrantsSchema
    })
    .strict();
const reviewedCacheSchema = z
    .object({
        version: z.literal(1),
        roles: z.record(z.string().min(1), reviewedCacheEntrySchema)
    })
    .strict();
type ReviewedCacheEntry = z.infer<typeof reviewedCacheEntrySchema>;
type ReviewedCache = Record<string, ReviewedCacheEntry>;

function reviewedCacheFile(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), "reviewed-cache.json");
}

function readReviewedCache(codexHome: string): ReviewedCache {
    const raw = privateRead(reviewedCacheFile(codexHome));
    if (!raw) return {};
    try {
        const parsed = reviewedCacheSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data.roles : {};
    } catch {
        return {};
    }
}

function writeReviewedCache(codexHome: string, roles: ReviewedCache): void {
    privateWrite(reviewedCacheFile(codexHome), JSON.stringify({ version: 1, roles }, null, 2) + "\n");
}

interface DiscoveredToolEntry {
    readonly name: string;
    readonly readOnlyHint: boolean;
}

async function discoverRawRemoteServerTools(
    server: string,
    descriptor: Record<string, unknown>,
    environment: NodeJS.ProcessEnv
): Promise<DiscoveredToolEntry[]> {
    const client = new Client({
        name: "autodev-mcp-gateway-policy-discovery",
        version: "1.0.0"
    });
    const transport = createRemoteMcpTransport(server, descriptor, environment);
    try {
        await client.connect(transport, { timeout: 20_000 });
        const discovered: DiscoveredToolEntry[] = [];
        const seenNames = new Set<string>();
        await listPaginatedMcpTools(client, (tool) => {
            if (seenNames.has(tool.name)) return;
            seenNames.add(tool.name);
            discovered.push({
                name: tool.name,
                readOnlyHint: tool.annotations?.readOnlyHint === true
            });
        });
        return discovered;
    } finally {
        await Promise.allSettled([client.close(), transport.close()]);
    }
}

async function resolveReviewedFromRoleContract(
    paths: ServicePaths,
    catalogue: Record<string, Record<string, unknown>>,
    role: string,
    workspace: string,
    node: string,
    gatewayEnvironment: Record<string, string>,
    environment: NodeJS.ProcessEnv,
    dependencies: McpGatewayDependencies,
    prior?: Pick<McpGatewayState, "policyFile" | "policyDigest" | "role" | "reviewed">,
    // Discovered tool lists shared across roles, by server and confinement.
    discovered?: Map<string, Promise<string[]>>,
    // Raw remote tool listings shared across read-only and writable roles.
    discoveredRemote?: Map<string, Promise<DiscoveredToolEntry[]>>
): Promise<{
    policyFile: string;
    policyDigest: string;
    reviewed: Record<string, string[]>;
}> {
    const hasSecret =
        dependencies.hasSecret ??
        ((name: string, currentEnvironment: NodeJS.ProcessEnv) =>
            Boolean(resolveManagedSecret(name, currentEnvironment) ?? readRuntimeSecret(name, currentEnvironment)));
    // The Commands backend serves only the operator-approved catalogue of the
    // Runtime home it runs from, and refuses to start without one. Its revision
    // is part of the reviewed policy, so approving one re-reviews the grants.
    const commandCatalogue = (dependencies.commandCatalogue ?? installedCommandCatalogueDigest)(paths.codexHome);
    const policyFile = canonicalPolicyPath(paths);
    const rawPolicy = readCanonicalPolicyRaw(paths);
    const policyDigest = computePolicyDigest(
        role,
        readCanonicalContractRaw(paths),
        rawPolicy,
        catalogue,
        secretAvailability(catalogue, hasSecret, environment),
        commandCatalogue,
        GATEWAY_RUNTIME_SOURCE,
        workspace
    );
    const contract = roleContract(role);
    const requiresDelegation = contract.mcp.includes(MCP_SERVER_XACPX);
    const roleMcpTools = (contract.mcpTools ?? {}) as Record<string, string[]>;
    const permissions = parseRulesyncExternalMcpPermissions(rawPolicy);
    const requiredAutoDevelopmentTools =
        contract.mcp.includes(MCP_SERVER_AUTODEV) && catalogue[MCP_SERVER_AUTODEV] !== undefined
            ? (roleMcpTools[MCP_SERVER_AUTODEV]?.length
                  ? roleMcpTools[MCP_SERVER_AUTODEV]
                  : (permissions.allowedTools[MCP_SERVER_AUTODEV] ?? [])
              ).filter((tool) => !permissions.deniedTools[MCP_SERVER_AUTODEV]?.has(tool))
            : [];
    // A role that owns delegation must not indefinitely reuse an incomplete
    // XACPX lifecycle review from an earlier degraded installation. The
    // reviewed inventory is distinct from the operator's external grant selection.
    if (
        canReuseReviewedPolicy(prior, role, policyFile, policyDigest, requiresDelegation ? [MCP_SERVER_XACPX] : []) &&
        (!requiresDelegation || missingRequiredXacpxTools(prior.reviewed[MCP_SERVER_XACPX]).length === 0) &&
        missingRequiredTools(requiredAutoDevelopmentTools, prior.reviewed[MCP_SERVER_AUTODEV]).length === 0
    ) {
        return { policyFile, policyDigest, reviewed: prior.reviewed };
    }

    const roleEnvironment = {
        ...gatewayEnvironment,
        ...chatgptRoleEnvironment(role, workspace)
    };
    const roleAllowedServers = new Set(contract.mcp);
    const discover =
        dependencies.discoverTools ??
        ((
            server: string,
            descriptor: Record<string, unknown>,
            currentPaths: ServicePaths,
            currentWorkspace: string,
            currentNode: string,
            currentGatewayEnvironment: Record<string, string>,
            currentEnvironment: NodeJS.ProcessEnv
        ) =>
            discoverServerTools(
                server,
                descriptor,
                currentPaths,
                currentWorkspace,
                currentNode,
                currentGatewayEnvironment,
                currentEnvironment,
                dependencies.backend,
                role,
                dependencies.discoveryProbe
            ));

    const missingCredentials = unavailableServers({
        catalogue,
        roleAllowedServers,
        requiredSecretNames,
        hasSecret: (name: string) => hasSecret(name, environment)
    });
    const candidates = Object.entries(catalogue).filter(([server, descriptor]) => {
        if (!roleAllowedServers.has(server) || descriptor.env !== undefined || missingCredentials.has(server)) return false;
        if (descriptor.url !== undefined) {
            if (descriptor.command !== undefined || !isApprovedRemoteUrl(descriptor.url)) return false;
            return descriptor.http_headers === undefined || isApprovedHeaderTemplates(descriptor.http_headers);
        }
        if (server === MCP_SERVER_COMMANDS && commandCatalogue === null) return false;
        return typeof descriptor.command === "string" && Boolean(descriptor.command.trim()) && hasExternalMcpProfile(server);
    });
    if (missingCredentials.size > 0) {
        writeErrorLine(unavailableServersMessage(role, missingCredentials));
    }
    if (commandCatalogue === null && roleAllowedServers.has(MCP_SERVER_COMMANDS) && catalogue[MCP_SERVER_COMMANDS] !== undefined)
        writeErrorLine(
            `MCP gateway (${role}): Commands MCP unavailable -- no approved command catalogue in ${approvedCommandCataloguePath(paths.codexHome)}.`
        );

    const resolvedEntries = await Promise.all(
        candidates.map(async ([server, descriptor]) => {
            const denied = permissions.deniedTools[server];
            const explicit = roleMcpTools[server]?.length ? roleMcpTools[server] : permissions.allowedTools[server];
            const discoverOnce = () => {
                // The Commands backend serves its role's grant, so what it lists
                // depends on the role, not only on read-only confinement.
                const isReadOnly = contract.readOnly === true;
                const key = server === MCP_SERVER_COMMANDS ? `${server}:${role}` : `${server}:${isReadOnly}`;
                const cached = discovered?.get(key);
                if (cached) return cached;
                const discoveryEnvironment =
                    server === MCP_SERVER_AUTODEV ? { ...roleEnvironment, [AUTODEV_DISABLE_KEYCHAIN_ENV]: "1" } : roleEnvironment;
                const tools =
                    discoveredRemote !== undefined && descriptor.url !== undefined && dependencies.discoverTools === undefined
                        ? (async (): Promise<string[]> => {
                              let rawPromise = discoveredRemote.get(server);
                              if (!rawPromise) {
                                  rawPromise = discoverRawRemoteServerTools(server, descriptor, environment);
                                  discoveredRemote.set(server, rawPromise);
                              }
                              const entries = await rawPromise;
                              return entries.filter((entry) => !isReadOnly || entry.readOnlyHint).map((entry) => entry.name);
                          })()
                        : discover(server, descriptor, paths, workspace, node, discoveryEnvironment, environment);
                discovered?.set(key, tools);
                return tools;
            };
            // Runtime-owned operations, Commands and required delegation must be
            // discovered even when the role names explicit tools. Grants are an
            // authorization ceiling, not proof that a backend exposes the tools.
            const isRequiredDiscovery = REQUIRED_DISCOVERY_SERVERS.has(server);
            const requiredTools = isRequiredDiscovery ? await discoverOnce() : [];
            const tools = isRequiredDiscovery
                ? requiredTools.filter((tool) => !explicit?.length || explicit.includes(tool))
                : explicit?.length
                  ? explicit
                  : await discoverOnce();
            const filtered = denied ? tools.filter((tool) => !denied.has(tool)) : tools;
            return filtered.length > 0 ? ([server, filtered] as const) : null;
        })
    );

    const reviewed = chatgptGrantsSchema.parse(
        Object.fromEntries(resolvedEntries.filter((entry): entry is readonly [string, string[]] => entry !== null))
    );
    if (requiresDelegation) {
        const missing = missingRequiredXacpxTools(reviewed[MCP_SERVER_XACPX]);
        if (missing.length > 0) {
            throw new Error(
                `MCP gateway (${role}): required XACPX delegation inventory is incomplete (missing: ${missing.join(", ")}); verify the canonical backend declaration and isolated MCP discovery before reconciling. No gateway generation changes applied.`
            );
        }
    }
    const missingAutoDevelopment = missingRequiredTools(requiredAutoDevelopmentTools, reviewed[MCP_SERVER_AUTODEV]);
    if (missingAutoDevelopment.length > 0) {
        throw new Error(
            `MCP gateway (${role}): required AutoDev operation inventory is incomplete (missing: ${missingAutoDevelopment.join(", ")}); no gateway generation changes applied.`
        );
    }
    return { policyFile, policyDigest, reviewed };
}

// ---------------------------------------------------------------------------
// Service state, readiness and lifecycle.
// ---------------------------------------------------------------------------

function gatewayStateFile(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), "gateway.json");
}

/**
Read the installed gateway state.

The state file is a projection of the current installation, not an
authority. A file whose shape no longer matches is treated as absent so the
next install re-projects it, while unreadable JSON still fails loudly.
*/
export function readMcpGatewayState(codexHome: string): McpGatewayState | undefined {
    const text = privateRead(gatewayStateFile(codexHome));
    return text ? parseMcpGatewayState(text) : undefined;
}

function parseMcpGatewayState(text: string): McpGatewayState | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error("MCP gateway state file is not valid JSON");
    }
    const result = gatewayStateSchema.safeParse(parsed);
    return result.success ? result.data : undefined;
}

/**
The installed generation's backend pool manifest.
*/
export function readInstalledMcpGatewayPool(codexHome: string, state: McpGatewayState): ChatgptBackendPoolConfig {
    const generation = generationPath(mcpGatewayDirectory(codexHome), state.generation);
    try {
        const configPath = path.join(generation, BACKEND_POOL_CONFIG_FILE);
        const rawConfig = privateRead(configPath);
        return chatgptBackendPoolConfigSchema.parse(JSON.parse(rawConfig));
    } catch {
        throw new Error("The installed gateway backend pool is unavailable or invalid.");
    }
}

export function readInstalledMcpGatewayConfig(codexHome: string, state: McpGatewayState): ChatgptSupergatewayConfig {
    const generation = generationPath(mcpGatewayDirectory(codexHome), state.generation);
    let config: ChatgptSupergatewayConfig;
    try {
        const raw = privateRead(path.join(generation, SUPERGATEWAY_CONFIG_FILE));
        config = supergatewayConfigSchema.parse(JSON.parse(raw));
    } catch {
        throw new Error("The installed gateway configuration is unavailable or invalid.");
    }
    if (config.port !== state.mcpPort) {
        throw new Error("The gateway configuration does not match its installed state.");
    }
    return config;
}

/**
Read completed and pending evidence from the same gateway publication.
*/
export function readMcpGatewayRuntimeEvidence(codexHome: string) {
    const ledger = readMcpGatewayObservations(codexHome);
    if (!ledger) return null;
    const servers = mcpRuntimeServersFromGateway(ledger);
    const isFresh = servers !== null && servers.every((server) => server.health !== "stale");
    return {
        publishedAt: ledger.publishedAt,
        servers,
        inFlight: isFresh ? ledger.inFlight : null,
        nativeTasks: isFresh ? ledger.nativeTasks : null,
        nativeTaskScopes: isFresh ? ledger.nativeTaskScopes : null,
        commandScheduler: isFresh ? (ledger.commandScheduler ?? null) : null
    };
}

/**
The raw installed gateway state, for revision digests.
*/
export function readMcpGatewayStateRaw(codexHome: string): string {
    return privateRead(gatewayStateFile(codexHome));
}

/**
How a service's listeners and health are observed.
*/
interface ServiceReadyDependencies {
    readonly listeners: (value: number) => string[];
    readonly probe: (value: number) => Promise<boolean>;
    readonly parentPid?: (pid: string) => string | null;
}

function defaultServiceReadyDependencies(): ServiceReadyDependencies {
    return {
        listeners: (value: number) =>
            runCommandSync("/usr/sbin/lsof", ["-nP", "-tiTCP:" + value, "-sTCP:LISTEN"], { stdio: "pipe", timeoutMs: 3000 })
                .stdout.trim()
                .split(LISTENER_SEPARATOR_PATTERN),
        probe: (value: number) => httpHealthProbe(`http://127.0.0.1:${value}/readyz`)(),
        parentPid: (pid: string) =>
            runCommandSync("/bin/ps", ["-o", "ppid=", "-p", pid], {
                stdio: "pipe",
                timeoutMs: 3000
            }).stdout.trim() || null
    };
}

/**
Whether the LaunchAgent `label` owns the single listener on each port (or
its direct child does) and each port answers `/readyz`.
*/
export async function isServiceReady(
    launchd: Pick<LaunchdClient, "print">,
    label: string,
    ports: readonly number[],
    dependencies: ServiceReadyDependencies = defaultServiceReadyDependencies()
): Promise<boolean> {
    try {
        const pid = LAUNCHD_PID_PATTERN.exec(launchd.print(label))?.[1];
        if (!pid) return false;
        // Each port is observed in turn, and the next one is only observed
        // after the previous one answered.
        const arePortsReady = async (remaining: readonly number[]): Promise<boolean> => {
            const [port, ...rest] = remaining;
            if (port === undefined) return true;
            const listeners = dependencies.listeners(port);
            if (listeners.length !== 1 || !listeners[0]) return false;
            const isOwned = listeners[0] === pid || dependencies.parentPid?.(listeners[0]) === pid;
            if (!isOwned || !(await dependencies.probe(port))) return false;
            return arePortsReady(rest);
        };
        const isReady: boolean = await arePortsReady(ports);
        return isReady;
    } catch {
        return false;
    }
}

export function isPortFree(port: number): boolean {
    const result = runCommandSync("/usr/sbin/lsof", ["-nP", "-tiTCP:" + port, "-sTCP:LISTEN"], { stdio: "pipe", timeoutMs: 3000 });
    return result.status === 1 && !result.stderr.trim();
}

/*
The reason a stage failed, as short as the operator can act on.
*/
export function failureDetail(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "unknown error");
    const trimmed = message.trim();
    return trimmed.length > 4000 ? `${trimmed.slice(0, 4000)}...` : trimmed || "unknown error";
}

export function defaultMcpGatewayDependencies(): McpGatewayDependencies {
    return {
        platform: process.platform,
        launchd: () => new LaunchdClient(),
        supergateway: resolveSupergateway,
        backend: externalMcpBackend,
        launchValues: resolveLaunchAgentValues,
        ready: (job, label, port) => isServiceReady(job, label, [port]),
        verifyPublishedInventory,
        portFree: isPortFree,
        drainCommands: (pid, codexHome) =>
            drainGatewayForReplacement(pid, gatewayReplacementStatusFile(codexHome), defaultGatewayReplacementDrainDependencies(writeLine)),
        wait: didWaitForProbe,
        run: runCheckedCommandSync
    };
}

/**
The LaunchAgent template a service label renders from.
*/
export function serviceTemplatePath(paths: ServicePaths, label: string): string {
    return path.join(paths.repositoryRoot, "config", "launchagents", label + ".plist");
}

export function serviceLaunchAgentPath(paths: ServicePaths, label: string): string {
    return path.join(paths.home, "Library", "LaunchAgents", label + ".plist");
}

function gatewayLaunchValues(paths: ServicePaths, state: McpGatewayState, values: LaunchAgentValues, runtimeSource?: string): LaunchAgentValues {
    return {
        ...values,
        service: {
            node: state.node,
            runner:
                runtimeSource === undefined
                    ? installedServiceRunner(paths, "cli/mcp-gateway-service.ts")
                    : path.join(runtimeSource, "cli/mcp-gateway-service.ts"),
            repositoryRoot: paths.repositoryRoot,
            codexHome: paths.codexHome,
            workingDirectory: state.workspace,
            servicePath: state.servicePath,
            logDirectory: mcpGatewayLogsDirectory(paths.codexHome)
        }
    };
}

interface RenderedGateway {
    supergateway: string;
    pool: string;
}

/**
Every declared role's full authorized surface for local clients. Roles the
ChatGPT ingress publishes reuse their reviewed grants (never an operator's
ChatGPT-only narrowing); tool discovery runs once per server and confinement.
*/
async function resolveLocalSurfaces(
    paths: ServicePaths,
    catalogue: Record<string, Record<string, unknown>>,
    published: ChatgptRoleSurface[],
    workspace: string,
    node: string,
    gatewayEnvironment: Record<string, string>,
    environment: NodeJS.ProcessEnv,
    dependencies: McpGatewayDependencies,
    reviewedCache: ReviewedCache,
    discovered: Map<string, Promise<string[]>> = new Map(),
    discoveredRemote: Map<string, Promise<DiscoveredToolEntry[]>> = new Map()
): Promise<{
    readonly surfaces: ChatgptRoleSurface[];
    readonly updatedCache: ReviewedCache;
    readonly cacheChanged: boolean;
}> {
    const updatedCache: ReviewedCache = { ...reviewedCache };
    let isCacheChanged = false;
    const resolved = await Promise.all(
        declaredRoleNames().map(async (role): Promise<ChatgptRoleSurface | null> => {
            if (roleContract(role).mcp.length === 0) return null;
            const existing = published.find((surface) => surface.role === role);
            if (existing) {
                return {
                    role,
                    grants: existing.reviewed,
                    reviewed: existing.reviewed
                };
            }
            const cached = reviewedCache[role];
            const result = await resolveReviewedFromRoleContract(
                paths,
                catalogue,
                role,
                workspace,
                node,
                gatewayEnvironment,
                environment,
                dependencies,
                cached ? { ...cached, role } : undefined,
                discovered,
                discoveredRemote
            );
            if (
                !cached ||
                cached.policyFile !== result.policyFile ||
                cached.policyDigest !== result.policyDigest ||
                JSON.stringify(cached.reviewed) !== JSON.stringify(result.reviewed)
            ) {
                updatedCache[role] = {
                    policyFile: result.policyFile,
                    policyDigest: result.policyDigest,
                    reviewed: result.reviewed
                };
                isCacheChanged = true;
            }
            return Object.keys(result.reviewed).length > 0 ? { role, grants: result.reviewed, reviewed: result.reviewed } : null;
        })
    );
    return {
        surfaces: resolved.filter((surface): surface is ChatgptRoleSurface => surface !== null),
        updatedCache,
        cacheChanged: isCacheChanged
    };
}

function renderGateway(
    paths: ServicePaths,
    catalogue: Record<string, Record<string, unknown>>,
    surfaces: ChatgptRoleSurface[],
    local: ChatgptRoleSurface[],
    workspace: string,
    node: string,
    mcpPort: number,
    dependencies: McpGatewayDependencies
): RenderedGateway {
    const backendFor = (server: string, backendRole: string) =>
        dependencies.backend(server, paths.repositoryRoot, workspace, node, paths.home, paths.codexHome, {
            role: backendRole,
            readOnly: roleContract(backendRole).readOnly === true,
            runtimeSource: GATEWAY_RUNTIME_SOURCE
        });
    const localSurfaces = {
        roles: local,
        apiKeyFile: localAdmissionPaths(paths.codexHome).keyFile
    };
    return {
        pool: renderChatgptBackendPoolConfig(catalogue, surfaces, workspace, backendFor, localSurfaces),
        supergateway: renderChatgptSupergatewayConfig(
            catalogue,
            surfaces,
            workspace,
            {
                port: mcpPort,
                apiKeyFile: mcpGatewayAuthPaths(paths.codexHome).keyFile,
                sessionTimeout: DEFAULT_CHATGPT_SESSION_TIMEOUT_MS
            },
            backendFor,
            localSurfaces
        )
    };
}

/**
Validate every published role against the live MCP inventory. Supergateway
may serve /readyz even after omitting a failed upstream at startup.
*/
export async function verifyPublishedInventory(config: ChatgptSupergatewayConfig, key: string): Promise<void> {
    const surfaces = Object.entries(config.mcpServers).flatMap(([role, surface]) => ("mcpServers" in surface ? [[role, surface] as const] : []));
    if (surfaces.length === 0) throw new Error("No published MCP role surfaces");
    await Promise.all(
        surfaces.map(async ([role, surface]) => {
            const endpoint = new URL(`http://127.0.0.1:${config.port}${surface.path}${surface.streamableHttpPath}`);
            const expected = qualifiedToolNames({
                ...config,
                mcpServers: { [role]: surface }
            });
            const control = surface.mcpServers[WORKSPACE_CONTROL_SERVER];
            await verifyLiveMcpInventory(endpoint, key, expected, control?.toolPrefix);
        })
    );
}

/**
Whether the installed gateway service matches its state and serves.
*/
export async function isMcpGatewayReady(paths: ServicePaths, dependencies = defaultMcpGatewayDependencies()): Promise<boolean> {
    try {
        const state = readMcpGatewayState(paths.codexHome);
        if (!state) return false;
        const launchValues = dependencies.launchValues(paths);
        if (state.node !== launchValues.nodeBin) return false;
        const directory = mcpGatewayDirectory(paths.codexHome);
        const generation = generationPath(directory, state.generation);
        const supergatewayRaw = privateRead(path.join(generation, SUPERGATEWAY_CONFIG_FILE));
        const poolRaw = privateRead(path.join(generation, BACKEND_POOL_CONFIG_FILE));
        if (!supergatewayRaw || !poolRaw || !isGatewayAuthValid(paths.codexHome) || !readLocalAdmission(paths.codexHome)) return false;
        const pool = chatgptBackendPoolConfigSchema.parse(JSON.parse(poolRaw));
        const config = supergatewayConfigSchema.parse(JSON.parse(supergatewayRaw));
        // Every external workspace-dependent server must use dynamic external
        // admission; static install-time stdio routes are retired at cutover.
        for (const [key, spec] of Object.entries(pool.servers)) {
            if (!key.startsWith("local.") && spec.kind === "stdio") return false;
        }
        // Every delegation-owning role has a required local XACPX route even
        // when the operator narrows the combined external tool selection.
        for (const role of declaredRoleNames()) {
            if (!roleContract(role).mcp.includes(MCP_SERVER_XACPX)) continue;
            const member = pool.servers[localPoolServerKey(role, MCP_SERVER_XACPX)];
            const surface = config.mcpServers[localSurfaceName(role, MCP_SERVER_XACPX)];
            if (
                !surface ||
                member?.kind !== "admitted" ||
                member.role !== role ||
                member.server !== MCP_SERVER_XACPX ||
                missingRequiredXacpxTools(member.tools).length > 0 ||
                "mcpServers" in surface ||
                (role === state.role && missingRequiredXacpxTools(state.reviewed[MCP_SERVER_XACPX]).length > 0)
            )
                return false;
        }
        const { keyFile } = mcpGatewayAuthPaths(paths.codexHome);
        const surfaces = Object.entries(config.mcpServers);
        if (
            surfaces.length === 0 ||
            config.host !== "127.0.0.1" ||
            config.port !== state.mcpPort ||
            // The one ChatGPT surface serves exactly the published roles.
            !pool.surface ||
            pool.surface.primaryRole !== state.role ||
            state.roles.some((role) => Object.values(pool.surface!.servers).every((byRole) => !Object.hasOwn(byRole, role))) ||
            surfaces.some(([name, surface]) =>
                "mcpServers" in surface
                    ? name !== CHATGPT_SURFACE_NAME ||
                      surface.sessionTimeout !== DEFAULT_CHATGPT_SESSION_TIMEOUT_MS ||
                      surface.apiKeyFile.replaceAll("$$", "$") !== keyFile
                    : surface.apiKeyFile.replaceAll("$$", "$") !== localAdmissionPaths(paths.codexHome).keyFile
            )
        )
            return false;
        const isReady =
            doesLaunchAgentMatch(
                serviceTemplatePath(paths, MCP_GATEWAY_LABEL),
                serviceLaunchAgentPath(paths, MCP_GATEWAY_LABEL),
                gatewayLaunchValues(paths, state, launchValues)
            ) && (await dependencies.ready(dependencies.launchd(), MCP_GATEWAY_LABEL, state.mcpPort));
        if (!isReady) return false;
        await dependencies.verifyPublishedInventory?.(config, privateRead(keyFile));
        return true;
    } catch {
        return false;
    }
}

/**
Reconcile the gateway service: render the reviewed surfaces, verify the
candidate, and (re)start the LaunchAgent only when something changed. A
failed candidate leaves the previous service running.
*/
export async function ensureMcpGateway(
    paths: ServicePaths,
    environment: NodeJS.ProcessEnv = process.env,
    config?: McpGatewayConfig,
    dependencies = defaultMcpGatewayDependencies()
): Promise<McpGatewayState> {
    if (dependencies.platform !== "darwin") throw new Error("The AutoDev MCP gateway service currently requires macOS");
    const directory = mcpGatewayDirectory(paths.codexHome);
    ensurePrivateDirectory(directory);
    const state: McpGatewayState = await withInstallLock(directory, () => {
        ensurePrivateDirectory(mcpGatewayLogsDirectory(paths.codexHome));
        return reconcileGateway(paths, directory, environment, config, dependencies);
    });
    return state;
}

/**
Restore the previous LaunchAgent configuration after a failed generation.
*/
function rollbackGatewayGeneration(launchd: ServiceLaunchd, plistFile: string, previousPlist: string, wasRunning: boolean): void {
    launchd.bootout(MCP_GATEWAY_LABEL);
    if (previousPlist) {
        privateWrite(plistFile, previousPlist);
        if (wasRunning) {
            launchd.enable(MCP_GATEWAY_LABEL);
            launchd.bootstrap(plistFile);
        } else launchd.disable(MCP_GATEWAY_LABEL);
    } else {
        rmSync(plistFile, { force: true });
        launchd.disable(MCP_GATEWAY_LABEL);
    }
}

/**
The grant selection the reconciliation publishes: the operator's explicit
selection when there is one, and the previous review's narrowed selection
otherwise.
*/
function resolveGatewayGrantSelection(
    config_: McpGatewayConfig | undefined,
    policyOverride: string | undefined,
    policyFile: string,
    prior: McpGatewayState | undefined,
    role: string
): Record<string, string[]> | undefined {
    if (config_) return Object.keys(config_.grants).length > 0 ? config_.grants : undefined;
    if (policyOverride) return chatgptGrantsSchema.parse(JSON.parse(readFileSync(policyFile, "utf8")));
    return previousGrantSelection(prior, role, policyFile);
}

async function reconcileGateway(
    paths: ServicePaths,
    directory: string,
    environment: NodeJS.ProcessEnv,
    config_: McpGatewayConfig | undefined,
    dependencies: McpGatewayDependencies
): Promise<McpGatewayState> {
    const prior = readMcpGatewayState(paths.codexHome);
    const launchd = dependencies.launchd();
    const workspace = validateChatgptWorkspace(
        config_?.workspace ?? (environment[MCP_GATEWAY_WORKSPACE_ENV]?.trim() || prior?.workspace || paths.repositoryRoot),
        paths.home,
        paths.codexHome
    );
    const primaryRole = resolveChatgptRole(config_?.role ?? (environment[MCP_GATEWAY_ROLE_ENV]?.trim() || prior?.role || DEFAULT_CHATGPT_ROLE));
    const roles = resolvePublishedRoles(
        primaryRole,
        config_?.roles ??
            parsePublishedRoles(environment[MCP_GATEWAY_ROLES_ENV]?.trim()) ??
            prior?.roles.filter((published) => published !== prior.role)
    );
    const role = roles[0]!;
    const launchValues = dependencies.launchValues(paths);
    const node = launchValues.nodeBin;
    const catalogue = readBridgeMcpCatalogue(paths.codexHome);
    const supergateway = dependencies.supergateway(GATEWAY_RUNTIME_SOURCE);
    const mcpPort = servicePort(environment[MCP_GATEWAY_PORT_ENV]?.trim() || prior?.mcpPort, DEFAULT_CHATGPT_MCP_PORT, MCP_GATEWAY_PORT_ENV);
    const servicePath = serviceSearchPath(paths.home, [node, supergateway]);
    const gatewayEnvironment = chatgptSupergatewayEnvironment(paths, workspace, node, servicePath, { role });
    const policyOverride = environment[MCP_GATEWAY_POLICY_FILE_ENV]?.trim();
    const discovered = new Map<string, Promise<string[]>>();
    const discoveredRemote = new Map<string, Promise<DiscoveredToolEntry[]>>();
    const reviewedCache = readReviewedCache(paths.codexHome);
    const [canonical, additionalPublishedEntries, localResolution] = await Promise.all([
        resolveReviewedFromRoleContract(
            paths,
            catalogue,
            role,
            workspace,
            node,
            gatewayEnvironment,
            environment,
            dependencies,
            prior,
            discovered,
            discoveredRemote
        ),
        Promise.all(
            roles
                .filter((publishedRole) => publishedRole !== role)
                .map(async (publishedRole) => {
                    const cached = reviewedCache[publishedRole];
                    const resolved = await resolveReviewedFromRoleContract(
                        paths,
                        catalogue,
                        publishedRole,
                        workspace,
                        node,
                        gatewayEnvironment,
                        environment,
                        dependencies,
                        cached ? { ...cached, role: publishedRole } : undefined,
                        discovered,
                        discoveredRemote
                    );
                    return [publishedRole, resolved] as const;
                })
        ),
        resolveLocalSurfaces(
            paths,
            catalogue,
            roles.map((publishedRole) => ({ role: publishedRole, grants: {}, reviewed: {} })),
            workspace,
            node,
            gatewayEnvironment,
            environment,
            dependencies,
            reviewedCache,
            discovered,
            discoveredRemote
        )
    ]);
    const additionalPublishedMap = new Map(additionalPublishedEntries);
    const policyFile = policyOverride ? path.resolve(policyOverride) : canonical.policyFile;
    const policyDigest = policyOverride
        ? createHash("sha256").update(readFileSync(policyFile, "utf8")).update("\n").update(canonical.policyDigest).digest("hex")
        : canonical.policyDigest;
    const reviewed = canonical.reviewed;
    const grantSelection = resolveGatewayGrantSelection(config_, policyOverride, policyFile, prior, role);
    // Explicit operator input is validated by rendering and must fail if
    // outside policy. Automatic reconciliation retains the selection but
    // only publishes its currently authorized and discovered intersection.
    const grants = chatgptGrantsSchema.parse(
        grantSelection ? (config_ || policyOverride ? grantSelection : availableGrantSelection(grantSelection, reviewed)) : reviewed
    );
    const surfaces: ChatgptRoleSurface[] = roles.map((publishedRole) => {
        if (publishedRole === role) {
            return { role, grants, reviewed };
        }
        const resolved = additionalPublishedMap.get(publishedRole)!;
        return {
            role: publishedRole,
            grants: resolved.reviewed,
            reviewed: resolved.reviewed
        };
    });
    const publishedByRole = new Map(surfaces.map((surface) => [surface.role, surface] as const));
    const local = localResolution.surfaces.map((surface) => {
        const publishedSurface = publishedByRole.get(surface.role);
        return publishedSurface
            ? {
                  role: surface.role,
                  grants: publishedSurface.reviewed,
                  reviewed: publishedSurface.reviewed
              }
            : surface;
    });
    if (localResolution.cacheChanged) {
        writeReviewedCache(paths.codexHome, localResolution.updatedCache);
    }
    ensureGatewayAuth(paths.codexHome);
    ensureLocalAdmission(paths.codexHome);
    const rendered = renderGateway(paths, catalogue, surfaces, local, workspace, node, mcpPort, dependencies);
    const nextState = (generation: string): McpGatewayState =>
        gatewayStateSchema.parse({
            version: 1,
            workspace,
            role,
            roles,
            policyFile,
            policyDigest,
            reviewed,
            grants,
            ...(grantSelection && { grantSelection }),
            generation,
            mcpPort,
            node,
            supergateway,
            servicePath
        });

    const isPriorGenerationReady = async (): Promise<boolean> => {
        if (!prior) return false;
        const isUnchanged = JSON.stringify(nextState(prior.generation)) === JSON.stringify(prior);
        let active: string | undefined;
        try {
            active = generationPath(directory, prior.generation);
        } catch {
            active = undefined;
        }
        if (
            isUnchanged &&
            active &&
            privateRead(path.join(active, SUPERGATEWAY_CONFIG_FILE)) === rendered.supergateway.trim() &&
            privateRead(path.join(active, BACKEND_POOL_CONFIG_FILE)) === rendered.pool.trim() &&
            (await isMcpGatewayReady(paths, dependencies))
        ) {
            writeLine(`AutoDev MCP gateway already ready: ${mcpGatewaySurfaceUrl(mcpPort)}`);
            return true;
        }
        return false;
    };
    if (await isPriorGenerationReady()) return prior!;

    const generation = mkdtempSync(path.join(directory, "generation-"));
    chmodSync(generation, 0o700);
    const config = path.join(generation, SUPERGATEWAY_CONFIG_FILE);
    const stagedFile = path.join(directory, "staged.json");
    const plistFile = serviceLaunchAgentPath(paths, MCP_GATEWAY_LABEL);
    const stateFile = gatewayStateFile(paths.codexHome);
    const previousPlist = existsSync(plistFile) ? readFileSync(plistFile, "utf8") : "";
    const wasRunning = launchd.isLoaded(MCP_GATEWAY_LABEL);
    const state = nextState(path.basename(generation));
    const stageGeneration = async (): Promise<void> => {
        let isStopped = false;
        let isCommitted = false;
        let isRollbackFailed = false;
        let stage = "staging";
        try {
            privateWrite(path.join(generation, BACKEND_POOL_CONFIG_FILE), rendered.pool);
            privateWrite(config, rendered.supergateway);
            stage = "supergateway config check";
            dependencies.run(supergateway, ["--config", config, "--checkConfig"], {
                cwd: workspace,
                env: {
                    ...gatewayEnvironment,
                    [CHATGPT_MCP_POOL_PORT_ENV]: "1",
                    [CHATGPT_MCP_POOL_TOKEN_ENV]: "check-config"
                },
                timeoutMs: 30_000
            });
            stage = "supergateway MCP probe";
            dependencies.run(node, [path.join(GATEWAY_RUNTIME_SOURCE, "mcp/chatgpt-supergateway-probe.ts"), supergateway, config], {
                cwd: workspace,
                env: gatewayEnvironment,
                timeoutMs: 60_000
            });
            const candidatePlist = path.join(generation, MCP_GATEWAY_LABEL + ".plist");
            renderLaunchAgent(
                serviceTemplatePath(paths, MCP_GATEWAY_LABEL),
                candidatePlist,
                gatewayLaunchValues(paths, state, launchValues, GATEWAY_RUNTIME_SOURCE)
            );

            stage = "command drain";
            const runningPid = wasRunning ? launchdJobPid(launchd.print(MCP_GATEWAY_LABEL)) : null;
            if (runningPid !== null && (await dependencies.drainCommands(runningPid, paths.codexHome)) === "unsupported")
                writeLine("The running MCP gateway predates command draining; replacing it cancels any command it is running");
            stage = "launchd stop";
            launchd.bootout(MCP_GATEWAY_LABEL);
            isStopped = true;
            stage = "gateway port check";
            if (!dependencies.portFree(mcpPort)) throw new Error(`MCP gateway port ${mcpPort} is already in use or could not be checked`);
            stage = "launchd start";
            privateWrite(stagedFile, JSON.stringify(state, null, 2) + "\n");
            privateWrite(plistFile, readFileSync(candidatePlist, "utf8"));
            launchd.enable(MCP_GATEWAY_LABEL);
            launchd.bootstrap(plistFile);
            stage = "gateway readiness";
            if (
                !(await dependencies.wait(
                    {
                        probe: () => dependencies.ready(launchd, MCP_GATEWAY_LABEL, mcpPort),
                        sleep
                    },
                    60_000
                ))
            )
                throw new Error("MCP gateway did not become ready");
            stage = "live MCP inventory";
            await dependencies.verifyPublishedInventory?.(
                supergatewayConfigSchema.parse(JSON.parse(rendered.supergateway)),
                privateRead(mcpGatewayAuthPaths(paths.codexHome).keyFile)
            );
            privateWrite(stateFile, JSON.stringify(state, null, 2) + "\n");
            isCommitted = true;
            writeLine(`AutoDev MCP gateway ready: ${mcpGatewaySurfaceUrl(mcpPort)} (roles: ${roles.join(", ")})`);
        } catch (error) {
            if (isStopped) {
                try {
                    rollbackGatewayGeneration(launchd, plistFile, previousPlist, wasRunning);
                } catch {
                    isRollbackFailed = true;
                    throw new Error(`MCP gateway setup (${stage}) and rollback failed; candidate generation retained for recovery`);
                }
            }
            const logHint = isStopped
                ? `Check ${path.join(mcpGatewayLogsDirectory(paths.codexHome), "stderr.log")}`
                : "The candidate failed before service restart; this error is from the current attempt.";
            throw new Error(`MCP gateway setup failed (${stage}): ${failureDetail(error)}; previous service configuration retained. ${logHint}`, {
                cause: error
            });
        } finally {
            rmSync(stagedFile, { force: true });
            if (!isCommitted && !isRollbackFailed) rmSync(generation, { recursive: true, force: true });
        }
    };
    await stageGeneration();
    // A previous generation is not needed after the new one is ready.
    if (prior?.generation && prior.generation !== state.generation)
        rmSync(path.join(directory, prior.generation), {
            recursive: true,
            force: true
        });
    return state;
}

/**
Run the gateway: the backend pool in-process and Supergateway as a child,
until Supergateway exits or launchd stops the service.
*/
export async function runMcpGatewayDaemon(
    paths: ServicePaths,
    environment: NodeJS.ProcessEnv | undefined,
    dependencies: {
        spawnProcess?: typeof spawn;
        backend?: typeof externalMcpBackend;
        // The isolated XACPX coordinator the catalogue launches against; the
        // composition root injects it because the platform layer may not
        // depend on the XACPX layer.
        discoveryProbe?: XacpxDiscoveryProbe;
    } = {}
): Promise<number> {
    const daemonEnvironment = environment ?? process.env;
    const directory = mcpGatewayDirectory(paths.codexHome);
    const stagedRaw = privateRead(path.join(directory, "staged.json"));
    const state = stagedRaw ? gatewayStateSchema.parse(JSON.parse(stagedRaw)) : readMcpGatewayState(paths.codexHome);
    if (!state) {
        process.stderr.write("AutoDev MCP gateway is not configured\n");
        return 1;
    }
    const generation = generationPath(directory, state.generation);
    const config = path.join(generation, SUPERGATEWAY_CONFIG_FILE);
    const poolRaw = privateRead(path.join(generation, BACKEND_POOL_CONFIG_FILE));
    if (!poolRaw || !existsSync(config) || !isGatewayAuthValid(paths.codexHome)) {
        process.stderr.write("AutoDev MCP gateway configuration or local auth files are missing\n");
        return 1;
    }
    const gatewayEnvironment = chatgptSupergatewayEnvironment(paths, state.workspace, state.node, state.servicePath, { role: state.role });
    // Commands and every agent executor this gateway serves use the managed
    // toolchain; report a missing or incompatible executable once, here.
    try {
        const { problems } = inspectManagedToolchain(paths.repositoryRoot, { ...daemonEnvironment, HOME: paths.home, CODEX_HOME: paths.codexHome });
        for (const problem of problems) process.stderr.write(`AutoDev MCP gateway preflight: managed toolchain: ${problem}\n`);
    } catch (error) {
        process.stderr.write(`AutoDev MCP gateway preflight: managed toolchain could not be inspected: ${errorMessage(error)}\n`);
    }
    const poolConfig = chatgptBackendPoolConfigSchema.parse(JSON.parse(poolRaw));
    const serve = async (xacpxCatalogueSocket?: string): Promise<number> => {
        let backendPool: ChatgptBackendPoolHandle | undefined;
        const commandsScheduler = new CommandScheduler();
        const ledger = publishedGatewayCallObservations(paths.codexHome, {
            nativeTasks: () => backendPool?.nativeTaskEvidence() ?? null,
            commandScheduler: () => (backendPool ? commandsScheduler.snapshot() : null)
        });
        const replacement = serveGatewayReplacementDrain({
            file: gatewayReplacementStatusFile(paths.codexHome),
            scheduler: commandsScheduler
        });
        let closing: Promise<void> | undefined;
        const closePool = (): Promise<void> => {
            closing ??= (async () => {
                // Stop publishing live evidence as soon as the gateway stops serving.
                ledger.close();
                replacement.close();
                await Promise.allSettled([commandsScheduler.close(), backendPool?.close()]);
            })();
            return closing;
        };
        try {
            backendPool = await startChatgptBackendPool(poolConfig, {
                gatewayEnv: gatewayEnvironment,
                commandsScheduler,
                ensureCodeGraphWorkspace: createAdmittedCodeGraphEnsurer(gatewayEnvironment),
                acquireCodeGraphReadLease: (workspace) => acquireCodeGraphReadLease(workspace, gatewayEnvironment),
                ...(xacpxCatalogueSocket && { xacpxCatalogueSocket }),
                secretEnv: daemonEnvironment,
                observations: ledger.observations,
                browserContinuation: { driver: createOpenCliChatgptTabDriver() },
                chatgptSessions: createChatgptSessionObserver((observation) =>
                    postRuntimeObservation(NATIVE_SESSION_EVENTS_PATH, observation, {
                        ...gatewayEnvironment,
                        CODEX_MODEL_ROUTER_PORT: daemonEnvironment.CODEX_MODEL_ROUTER_PORT
                    })
                ),
                admission: createGatewayAdmission({
                    repositoryRoot: paths.repositoryRoot,
                    node: state.node,
                    home: paths.home,
                    codexHome: paths.codexHome,
                    catalogueWorkspace: state.workspace,
                    // Launchd runs this module from a physical source generation.
                    // A failed or concurrent install may already have repointed src;
                    // dynamic backends must use the same generation as this daemon.
                    runtimeSource: GATEWAY_RUNTIME_SOURCE,
                    ...(dependencies.backend && { backend: dependencies.backend })
                })
            });
            const gateway = (dependencies.spawnProcess ?? spawn)(state.supergateway, ["--config", config, "--exitWithProcess", String(process.pid)], {
                cwd: state.workspace,
                env: {
                    ...gatewayEnvironment,
                    [CHATGPT_MCP_POOL_PORT_ENV]: String(backendPool.port),
                    [CHATGPT_MCP_POOL_TOKEN_ENV]: backendPool.token
                },
                stdio: ["pipe", "inherit", "inherit"]
            });
            // Keep the supervisor's stop handlers installed until command cleanup
            // has settled, including if launchd sends another termination signal.
            return await superviseChild(gateway, "Supergateway", closePool);
        } finally {
            // Also dispose of a pool whose child failed to launch.
            await closePool();
        }
    };
    // Supergateway builds its inventory eagerly. A catalogue launch must not
    // register against a Router that may still be booting or changing generation.
    // Actual tool/task calls still use the live Router socket in gatewayEnv.
    if (Object.values(poolConfig.servers).every((spec) => spec.kind === "remote" || spec.server !== MCP_SERVER_XACPX)) {
        const servedStatus: number = await serve();
        return servedStatus;
    }
    if (!dependencies.discoveryProbe) {
        process.stderr.write("AutoDev MCP gateway catalogue needs the isolated XACPX coordinator probe, which the composition root must supply\n");
        return 1;
    }
    const probedStatus: number = await dependencies.discoveryProbe(state.workspace, paths.repositoryRoot, gatewayEnvironment, (probe) =>
        serve(probe.XACPX_ORCHESTRATION_SOCKET)
    );
    return probedStatus;
}

/**
Forward launchd's stop signals to a service's child and resolve with its
exit code, then release `cleanup`.
*/
export async function superviseChild(child: ChildProcess, name: string, cleanup: () => Promise<void> = async () => {}): Promise<number> {
    let isStopping = false;
    let cleanupPromise: Promise<void> | undefined;
    const beginCleanup = (): Promise<void> => {
        cleanupPromise ??= (async (): Promise<void> => {
            try {
                await cleanup();
            } catch {
                // A cleanup failure must not change the child's exit code.
            }
        })();
        return cleanupPromise;
    };
    const forward = (signal: NodeJS.Signals) => (): void => {
        isStopping = true;
        // Begin stopping admission and settling commands as soon as launchd
        // requests shutdown, not after the transport child eventually exits.
        void beginCleanup();
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    const onSigterm = forward("SIGTERM");
    const onSigint = forward("SIGINT");
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);
    try {
        return await new Promise<number>((resolve) => {
            child.once("error", () => {
                process.stderr.write(`${name} failed to start\n`);
                resolve(1);
            });
            child.once("exit", (code) => {
                if (isStopping) {
                    resolve(0);
                    return;
                }
                process.stderr.write(`${name} exited unexpectedly\n`);
                resolve(code || 1);
            });
        });
    } finally {
        try {
            await beginCleanup();
        } finally {
            process.removeListener("SIGTERM", onSigterm);
            process.removeListener("SIGINT", onSigint);
        }
    }
}

/**
Wait until the gateway answers `/readyz`.
*/
export function didWaitForMcpGateway(mcpPort: number, timeoutMs = 30_000): Promise<boolean> {
    const probe = httpHealthProbe(`http://127.0.0.1:${mcpPort}/readyz`);
    return didWaitForProbe({ sleep, probe }, timeoutMs);
}
