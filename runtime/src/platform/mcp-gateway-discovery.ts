/**
Role contract tool discovery, remote MCP transport inspection, and cached
reviewed grant resolution for the AutoDev MCP gateway.
*/
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { z } from "zod";

import {
    CANONICAL_CHATGPT_POLICY_RELATIVE,
    CANONICAL_EXECUTION_CONTRACT_RELATIVE,
    chatgptGrantsSchema,
    chatgptRoleEnvironment,
    isApprovedHeaderTemplates,
    isApprovedRemoteUrl,
    parseRulesyncExternalMcpPermissions,
    requiredRemoteSecretNames
} from "../config/render-chatgpt-supergateway.ts";
import { describeMcpBackendStartupFailure } from "../mcp/backend-startup-diagnostics.ts";
import { type externalMcpBackend, hasExternalMcpProfile } from "../mcp/chatgpt-filesystem-sandbox.ts";
import { localMcpCredentialEnvironment, requiredLaunchSecretNames } from "../mcp/launcher.ts";
import { listPaginatedMcpTools } from "../mcp/tool-discovery.ts";
import { roleContract } from "../shared/execution-contract.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { resolveRemoteMcpHeaders } from "../shared/mcp-headers.ts";
import { privateRead, privateWrite } from "../shared/private-service-files.ts";
import { AUTODEV_DISABLE_KEYCHAIN_ENV, readRuntimeSecret } from "../shared/runtime-secrets.ts";
import { compareStrings } from "../shared/sorting.ts";
import { MCP_SERVER_AUTODEV, MCP_SERVER_COMMANDS, MCP_SERVER_FILESYSTEM, MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import type { XacpxDiscoveryProbe } from "../shared/xacpx-discovery.ts";
import { probeEmptyXacpxPeerList } from "../shared/xacpx-peer-listing.ts";
import { installedCommandCatalogueDigest, installedCommandCataloguePath } from "./command-catalogue-install.ts";
import {
    canReuseReviewedPolicy,
    computePolicyDigest,
    missingRequiredTools,
    missingRequiredXacpxTools,
    REQUIRED_XACPX_PEER_TOOLS,
    unavailableServers,
    unavailableServersMessage
} from "./mcp-gateway-policy-review.ts";
import { RUNTIME_SOURCE_LINK } from "./runtime-source-generation.ts";

const REQUIRED_DISCOVERY_SERVERS = new Set<string>([MCP_SERVER_AUTODEV, MCP_SERVER_COMMANDS, MCP_SERVER_XACPX]);
const DISCOVERY_STDERR_TAIL_CHARS = 2000;

export interface GatewayDiscoveryPaths {
    readonly repositoryRoot: string;
    readonly home: string;
    readonly codexHome: string;
}

export interface GatewayDiscoveryDependencies {
    readonly backend: typeof externalMcpBackend;
    readonly hasSecret?: (name: string, environment: NodeJS.ProcessEnv) => boolean;
    readonly commandCatalogue?: (runtimeHome: string) => string | null;
    readonly discoverTools?: (
        server: string,
        descriptor: Record<string, unknown>,
        paths: GatewayDiscoveryPaths,
        workspace: string,
        node: string,
        gatewayEnvironment: Record<string, string>,
        environment: NodeJS.ProcessEnv
    ) => Promise<string[]>;
    readonly discoveryProbe?: XacpxDiscoveryProbe;
}

export interface ReviewedCachePrior {
    readonly policyFile: string;
    readonly policyDigest: string;
    readonly role: string;
    readonly reviewed: Record<string, string[]>;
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
export type ReviewedCache = Record<string, ReviewedCacheEntry>;

export interface DiscoveredToolEntry {
    readonly name: string;
    readonly readOnlyHint: boolean;
}

function canonicalPolicyPath(paths: GatewayDiscoveryPaths): string {
    return path.join(paths.repositoryRoot, CANONICAL_CHATGPT_POLICY_RELATIVE);
}

/**
Read the canonical RuleSync external MCP permission declaration text.
*/
export function readCanonicalPolicyRaw(paths: GatewayDiscoveryPaths): string {
    return readFileSync(canonicalPolicyPath(paths), "utf8");
}

/**
Read the canonical execution contract text when present, returning empty string if absent.
*/
export function readCanonicalContractRaw(paths: GatewayDiscoveryPaths): string {
    try {
        return readFileSync(path.join(paths.repositoryRoot, CANONICAL_EXECUTION_CONTRACT_RELATIVE), "utf8");
    } catch {
        return "";
    }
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

function discoverServerTools(
    server: string,
    descriptor: Record<string, unknown>,
    paths: GatewayDiscoveryPaths,
    workspace: string,
    node: string,
    gatewayEnvironment: Record<string, string>,
    environment: NodeJS.ProcessEnv,
    backendResolver: typeof externalMcpBackend,
    role: string,
    runtimeSource: string,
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
                          runtimeSource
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
                                        ...localMcpCredentialEnvironment(server, environment),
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

function reviewedCacheFile(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), "reviewed-cache.json");
}

/**
Read cached reviewed tool inventories by role.
*/
export function readReviewedCache(codexHome: string): ReviewedCache {
    const raw = privateRead(reviewedCacheFile(codexHome));
    if (!raw) return {};
    try {
        const parsed = reviewedCacheSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data.roles : {};
    } catch {
        return {};
    }
}

/**
Persist cached reviewed tool inventories by role.
*/
export function writeReviewedCache(codexHome: string, roles: ReviewedCache): void {
    privateWrite(reviewedCacheFile(codexHome), JSON.stringify({ version: 1, roles }, null, 2) + "\n");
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

/**
Resolve the reviewed backend tool surface for one role contract, reusing cached
discovery when policy and secret availability are unchanged.
*/
export async function resolveReviewedFromRoleContract(
    paths: GatewayDiscoveryPaths,
    catalogue: Record<string, Record<string, unknown>>,
    role: string,
    workspace: string,
    node: string,
    gatewayEnvironment: Record<string, string>,
    environment: NodeJS.ProcessEnv,
    dependencies: GatewayDiscoveryDependencies,
    runtimeSource: string,
    prior?: ReviewedCachePrior,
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
        dependencies.hasSecret ?? ((name: string, currentEnvironment: NodeJS.ProcessEnv) => Boolean(readRuntimeSecret(name, currentEnvironment)));
    // The Commands backend serves only the installed catalogue of the Runtime
    // home it runs from, and refuses to start without one. Its revision is part
    // of the reviewed policy, so installing a new one re-reviews the grants.
    const commandCatalogue = (dependencies.commandCatalogue ?? installedCommandCatalogueDigest)(paths.codexHome);
    const policyFile = canonicalPolicyPath(paths);
    const rawPolicy = readCanonicalPolicyRaw(paths);
    const installedSourceLink = path.join(paths.codexHome, RUNTIME_SOURCE_LINK);
    const runtimeGeneration = existsSync(installedSourceLink) ? realpathSync(installedSourceLink) : runtimeSource;
    const policyDigest = computePolicyDigest(
        role,
        readCanonicalContractRaw(paths),
        rawPolicy,
        catalogue,
        secretAvailability(catalogue, hasSecret, environment),
        commandCatalogue,
        runtimeGeneration,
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
            currentPaths: GatewayDiscoveryPaths,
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
                runtimeSource,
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
            `MCP gateway (${role}): Commands MCP unavailable -- no installed command catalogue in ${installedCommandCataloguePath(paths.codexHome)}.`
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
