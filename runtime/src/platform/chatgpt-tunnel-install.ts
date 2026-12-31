/**
The optional ChatGPT tunnel: OpenAI's `tunnel-client` publishing the shared
AutoDev MCP gateway's role surfaces to ChatGPT.

The tunnel is only a client of the gateway (`mcp-gateway-service.ts`). It
owns the OpenAI tunnel identity, the runtime credential, and its own
LaunchAgent; it never starts, configures or stops the gateway, so disabling
or losing the tunnel leaves local MCP access untouched.
*/
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { runCheckedCommandSync, runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import satisfies from "semver/functions/satisfies.js";
import { isMap, parseDocument, Scalar } from "yaml";
import { z } from "zod";

import { parseCliVersion } from "../shared/cli-version.ts";
import { type ChatgptTunnelMutation, chatgptTunnelMutationSchema, type ChatgptTunnelStatus } from "../shared/core-contract.ts";
import { isEntryPoint } from "../shared/entry-point.ts";
import { resolveCommandOnPath } from "../shared/executables.ts";
import { didDeleteKeychainSecret, readKeychainSecret, writeKeychainSecret } from "../shared/runtime-secrets.ts";
import { homebrewInvocation } from "./dependencies.ts";
import { doesLaunchAgentMatch, type LaunchAgentValues, renderLaunchAgent } from "./macos/launchagent.ts";
import { didWaitForMcpGateway, superviseChild } from "./mcp-gateway-daemon.ts";
import { readCanonicalContractRaw, readCanonicalPolicyRaw } from "./mcp-gateway-discovery.ts";
import {
    defaultMcpGatewayDependencies,
    dependencyEnvironment,
    ensurePrivateDirectory,
    failureDetail,
    generationPath,
    installedServiceRunner,
    mcpGatewayAuthPaths,
    type McpGatewayDependencies,
    type McpGatewayState,
    mcpGatewaySurfaceStatus,
    mcpGatewaySurfaceUrl,
    privateRead,
    privateWrite,
    readMcpGatewayState,
    readMcpGatewayStateRaw,
    serviceLaunchAgentPath,
    type ServicePaths,
    servicePort,
    serviceSearchPath,
    serviceTemplatePath,
    withInstallLock
} from "./mcp-gateway-service.ts";
import { sleep } from "./sleep.ts";

const label = "com.codex.autodev-chatgpt-tunnel";
const defaultPort = 3311;
export const CHATGPT_TUNNEL_API_KEY_ENV = "AUTODEV_CHATGPT_TUNNEL_API_KEY";
export const CHATGPT_TUNNEL_PORT_ENV = "AUTODEV_CHATGPT_TUNNEL_PORT";
const CHATGPT_TUNNEL_API_KEY_REF = `env:${CHATGPT_TUNNEL_API_KEY_ENV}`;

/**
The shapes the tunnel install inspects: a runtime key's characters, the HTTP
status a failed tunnel call reports and a remote tunnel ID.
*/
const RUNTIME_KEY_CONTROL_CHARACTER_PATTERN = /[\p{Cc}\s]/u;
const TUNNEL_ERROR_STATUS_PATTERN = /(?:HTTP|status(?: code)?)[\s:=]{0,4}(401|403|404|429|5\d\d)\b/iu;
const TUNNEL_ID_PATTERN = /^tunnel_[a-zA-Z0-9_-]+$/u;

const tunnelServerUrlEntrySchema = z
    .object({
        channel: z.string(),
        url: z.string()
    })
    .loose();

const tunnelControlPlaneSchema = z
    .object({
        api_key: z.string()
    })
    .loose();

const tunnelMcpSchema = z
    .object({
        server_urls: z.array(tunnelServerUrlEntrySchema)
    })
    .loose();

const tunnelProfileSchema = z
    .object({
        control_plane: tunnelControlPlaneSchema,
        mcp: tunnelMcpSchema
    })
    .loose();

export type ChatgptTunnelMode = "reconcile" | "enable" | "disable";

// Unknown keys are stripped: the tunnel state only records what the tunnel
// itself owns.
const installedStateSchema = z.object({
    // The private directory holding the generated tunnel-client profile.
    generation: z.string().regex(/^generation-[a-zA-Z0-9_-]+$/u),
    port: z.number().int().min(1024).max(65_535),
    organizationId: z.string().min(1),
    workspaceId: z.string().min(1),
    tunnelId: z.string().regex(/^tunnel_[a-zA-Z0-9_-]+$/u),
    binary: z.string().refine(path.isAbsolute),
    servicePath: z.string().min(1),
    node: z.string().refine(path.isAbsolute)
});
const stateSchema = z.discriminatedUnion("enabled", [
    installedStateSchema.extend({
        version: z.literal(1),
        enabled: z.literal(true)
    }),
    z.object({
        version: z.literal(1),
        enabled: z.literal(false),
        prior: installedStateSchema.optional()
    })
]);
type TunnelState = z.infer<typeof stateSchema>;
type InstalledState = z.infer<typeof installedStateSchema>;
function installedState(state: TunnelState | null): InstalledState | null {
    if (!state) return null;
    if (!state.enabled) return state.prior ?? null;
    const { enabled: _enabled, version: _version, ...installed } = state;
    return installed;
}

function tunnelDirectory(codexHome: string): string {
    return path.join(codexHome, "chatgpt-tunnel");
}

function tunnelStateFile(codexHome: string): string {
    return path.join(tunnelDirectory(codexHome), "gateway.json");
}

export function validateRuntimeKey(key: string, administrator?: string): void {
    if (key === administrator || !key || RUNTIME_KEY_CONTROL_CHARACTER_PATTERN.test(key) || key.startsWith("sk-admin"))
        throw new Error("Supply a restricted runtime API key with Tunnels Read + Use, not an administrator key");
}

export function tunnelClientMcpEnvironment(authHeaderFile: string): Record<string, string> {
    return {
        MCP_OAUTH_DISCOVERY: "disabled",
        MCP_EXTRA_HEADERS: `Authorization: file:${authHeaderFile}`,
        MCP_DISCOVERY_EXTRA_HEADERS: `Authorization: file:${authHeaderFile}`
    };
}

/**
The oldest tunnel-client release whose header-file and discovery options the
LaunchAgent relies on. Pre-releases never satisfy it: semver excludes them from
a range unless the range names the same tuple.
*/
const TUNNEL_CLIENT_SUPPORTED_RANGE = ">=0.0.21";

export function isTunnelClientSupported(version: string): boolean {
    const parsed = parseCliVersion(version);
    return parsed !== null && satisfies(parsed, TUNNEL_CLIENT_SUPPORTED_RANGE);
}

function tunnelBinary(environment: NodeJS.ProcessEnv): string {
    const searchPath = [environment.PATH, process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin"]
        .filter((entry): entry is string => Boolean(entry))
        .join(path.delimiter);
    let binary = resolveCommandOnPath("tunnel-client", searchPath);
    const isSupported = (candidate: string): boolean => {
        const result = runCommandSync(candidate, ["--version"], {
            env: environment,
            stdio: ["ignore", "pipe", "pipe"],
            timeoutMs: 5000
        });
        return result.status === 0 && isTunnelClientSupported(result.stdout);
    };
    if (binary && isSupported(binary)) return binary;
    const brew = resolveCommandOnPath("brew", searchPath);
    if (!brew) throw new Error("Homebrew is required to install OpenAI tunnel-client >= 0.0.21");
    if (!binary) {
        const tap = homebrewInvocation(brew, ["tap", "openai/tools"]);
        runCheckedCommandSync(tap.command, tap.args, {
            env: environment,
            stdio: "inherit"
        });
    }
    const invocation = homebrewInvocation(brew, [binary ? "upgrade" : "install", "openai/tools/tunnel-client"]);
    runCheckedCommandSync(invocation.command, invocation.args, {
        env: environment,
        stdio: "inherit"
    });
    binary = resolveCommandOnPath("tunnel-client", searchPath);
    if (!binary || !isSupported(binary)) throw new Error("OpenAI tunnel-client >= 0.0.21 is required");
    return binary;
}

class TunnelMetadataError extends Error {
    readonly isTransient: boolean;
    constructor(message: string, isTransient: boolean) {
        super(message);
        this.isTransient = isTransient;
    }
}

const tunnelMetadataSchema = z.object({
    id: z.string().optional(),
    tunnel_id: z.string().optional(),
    organization_ids: z.array(z.string()).optional(),
    workspace_ids: z.array(z.string()).optional()
});

export function tunnelMetadata(binary: string, arguments_: string[], environment: NodeJS.ProcessEnv): z.infer<typeof tunnelMetadataSchema> {
    const childEnvironment = { ...environment };
    // OpenAI's tunnel-client 0.0.21 `admin tunnels get` only reads
    // CONTROL_PLANE_API_KEY / OPENAI_API_KEY / OPENAI_ADMIN_KEY; adapt at this
    // external subprocess boundary without exposing CONTROL_PLANE_API_KEY elsewhere.
    if (
        arguments_[0] === "get" &&
        Object.hasOwn(childEnvironment, CHATGPT_TUNNEL_API_KEY_ENV) &&
        childEnvironment[CHATGPT_TUNNEL_API_KEY_ENV] !== ""
    ) {
        childEnvironment.CONTROL_PLANE_API_KEY = childEnvironment[CHATGPT_TUNNEL_API_KEY_ENV];
        delete childEnvironment[CHATGPT_TUNNEL_API_KEY_ENV];
    }
    const result = runCommandSync(binary, ["admin", "--json", "tunnels", ...arguments_], {
        env: childEnvironment,
        stdio: ["ignore", "pipe", "pipe"],
        timeoutMs: 10_000
    });
    try {
        if (result.status !== 0) throw new Error("tunnel-client failed");
        return tunnelMetadataSchema.parse(JSON.parse(result.stdout));
    } catch {
        // Inspect only the category; never expose the original output or argv.
        const status = TUNNEL_ERROR_STATUS_PATTERN.exec(result.stderr)?.[1];
        const reason =
            status === "401" || status === "403"
                ? "credential unauthorized"
                : status === "404"
                  ? "tunnel not found"
                  : status === "429"
                    ? "rate limited"
                    : "invalid response or transport failure";
        throw new TunnelMetadataError(
            `OpenAI tunnel ${arguments_[0]} failed (${reason}); verify account authorization and tunnel scope in Platform`,
            status === "404"
        );
    }
}

export function assertTunnelScope(metadata: z.infer<typeof tunnelMetadataSchema>, id: string, org: string, workspace: string): void {
    if (
        (metadata.id ?? metadata.tunnel_id) !== id ||
        metadata.organization_ids?.length !== 1 ||
        !metadata.organization_ids.includes(org) ||
        metadata.workspace_ids?.length !== 1 ||
        !metadata.workspace_ids.includes(workspace)
    )
        throw new Error("Tunnel does not belong to the configured organization and ChatGPT workspace");
}

export function createTunnel(binary: string, environment: NodeJS.ProcessEnv, org: string, workspace: string): string {
    if (!environment.OPENAI_ADMIN_KEY) throw new Error("Supply an existing CONTROL_PLANE_TUNNEL_ID or an OPENAI_ADMIN_KEY to create a tunnel");
    const result = tunnelMetadata(
        binary,
        [
            "create",
            "--name",
            "AutoDev ChatGPT",
            "--description",
            "Private AutoDev MCP gateway",
            "--organization-id",
            org,
            "--workspace-id",
            workspace
        ],
        environment
    );
    const id = result.id ?? result.tunnel_id;
    if (!id) throw new Error("Tunnel creation did not return an ID; inspect Platform before retrying");
    return id;
}

/*
The channel `tunnel-client` requires every tunnel to publish.

The daemon refuses to start, and `doctor` fails, unless one MCP target is
addressed by this channel: it is the tunnel's default route, the one a
connector that names no channel of its own lands on. AutoDev publishes its
one ChatGPT surface there.
*/
export const CHATGPT_TUNNEL_MAIN_CHANNEL = "main";

function quotedYamlString(value: string): Scalar<string> {
    const scalar = new Scalar(value);
    scalar.type = Scalar.QUOTE_DOUBLE;
    return scalar;
}

function hasFileApiKey(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(hasFileApiKey);
    if (typeof value !== "object" || value === null) return false;
    return Object.entries(value).some(([key, entry]) =>
        key === "api_key" && typeof entry === "string" ? entry.trimStart().startsWith("file:") : hasFileApiKey(entry)
    );
}

/**
Verify the generated tunnel profile YAML structurally against the expected
control-plane credential reference and gateway channels.
*/
export function isTunnelProfileCurrent(profileText: string, channels: ReadonlyArray<{ readonly channel: string; readonly url: string }>): boolean {
    const document = parseDocument(profileText);
    if (document.errors.length > 0 || !isMap(document.contents) || document.has("commands")) return false;
    const raw: unknown = document.toJS();
    if (hasFileApiKey(raw)) return false;
    const parsed = tunnelProfileSchema.safeParse(raw);
    if (!parsed.success || parsed.data.control_plane.api_key !== CHATGPT_TUNNEL_API_KEY_REF) return false;
    return isDeepStrictEqual(
        parsed.data.mcp.server_urls.map(({ channel, url }) => ({ channel, url })),
        channels
    );
}

/**
Rewrite the generated tunnel profile's routing table to the gateway's channels.

The profile is the tunnel's own routing table; updating `mcp.server_urls` via
the YAML AST preserves unrelated settings and comments while matching what
`doctor` and readiness checks validate.
*/
export function withTunnelProfileChannels(profileText: string, channels: ReadonlyArray<{ readonly channel: string; readonly url: string }>): string {
    const document = parseDocument(profileText);
    if (document.errors.length > 0 || !isMap(document.contents)) {
        throw new Error("Tunnel profile is not a valid YAML mapping");
    }
    if (!document.has("mcp")) throw new Error("Tunnel profile has no mcp section");
    const serverUrls = channels.map((entry) => ({
        channel: entry.channel,
        url: quotedYamlString(entry.url)
    }));
    if (isMap(document.get("mcp"))) document.setIn(["mcp", "server_urls"], serverUrls);
    else document.set("mcp", { server_urls: serverUrls });
    return document.toString();
}

/*
The tunnel's channel and the gateway surface it reaches: every role is served
by the one ChatGPT surface, so the tunnel carries it on its `main` channel.
*/
function gatewayChannels(gateway: McpGatewayState): { channel: string; url: string }[] {
    return [{ channel: CHATGPT_TUNNEL_MAIN_CHANNEL, url: mcpGatewaySurfaceUrl(gateway.mcpPort) }];
}

function stateAt(file: string): TunnelState | null {
    const text = privateRead(file);
    if (!text) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error("ChatGPT tunnel state file is not valid JSON");
    }
    const result = stateSchema.safeParse(parsed);
    return result.success ? result.data : null;
}

/*
The revision a Control API mutation must name: it changes whenever the
tunnel, the gateway, or the reviewed policy they derive from changes.
*/
function controlRevision(paths: ServicePaths, reviewed: unknown): string {
    return createHash("sha256")
        .update(privateRead(tunnelStateFile(paths.codexHome)))
        .update("\n")
        .update(readMcpGatewayStateRaw(paths.codexHome))
        .update("\n")
        .update(JSON.stringify(reviewed))
        .update(readCanonicalPolicyRaw(paths))
        .update(readCanonicalContractRaw(paths))
        .digest("hex");
}

export interface ChatgptTunnelDependencies extends McpGatewayDependencies {
    tunnelBinary(environment: NodeJS.ProcessEnv): string;
    metadata: typeof tunnelMetadata;
    create: typeof createTunnel;
    readKey(environment: NodeJS.ProcessEnv): string | null;
    writeKey(key: string, environment: NodeJS.ProcessEnv): void;
    deleteKey(environment: NodeJS.ProcessEnv): boolean;
}

function defaultTunnelDependencies(): ChatgptTunnelDependencies {
    return {
        ...defaultMcpGatewayDependencies(),
        tunnelBinary,
        metadata: tunnelMetadata,
        create: createTunnel,
        readKey: (environment) => readKeychainSecret(CHATGPT_TUNNEL_API_KEY_ENV, environment),
        writeKey: (key, environment) => writeKeychainSecret(CHATGPT_TUNNEL_API_KEY_ENV, key, environment),
        deleteKey: (environment) => didDeleteKeychainSecret(CHATGPT_TUNNEL_API_KEY_ENV, environment)
    };
}

function tunnelLaunchValues(paths: ServicePaths, state: InstalledState, values: LaunchAgentValues): LaunchAgentValues {
    const directory = tunnelDirectory(paths.codexHome);
    return {
        ...values,
        service: {
            node: state.node,
            runner: installedServiceRunner(paths, "platform/chatgpt-tunnel-install.ts"),
            repositoryRoot: paths.repositoryRoot,
            codexHome: paths.codexHome,
            workingDirectory: directory,
            servicePath: state.servicePath,
            logDirectory: directory
        }
    };
}

export async function isChatgptTunnelHealthy(
    paths: ServicePaths,
    dependencies: ChatgptTunnelDependencies = defaultTunnelDependencies()
): Promise<boolean> {
    try {
        const directory = tunnelDirectory(paths.codexHome);
        const plist = serviceLaunchAgentPath(paths, label);
        const state = stateAt(tunnelStateFile(paths.codexHome));
        if (!state) return !existsSync(plist);
        const launchd = dependencies.launchd(paths.home);
        if (state.enabled === false) return !launchd.isLoaded(label) && !existsSync(plist);
        const gateway = readMcpGatewayState(paths.codexHome);
        if (!gateway || gateway.mcpPort === state.port) return false;
        const launchValues = dependencies.launchValues(paths);
        if (state.node !== launchValues.nodeBin) return false;
        const profileText = readFileSync(path.join(generationPath(directory, state.generation), "autodev.yaml"), "utf8");
        const key = process.env[CHATGPT_TUNNEL_API_KEY_ENV]?.trim() || dependencies.readKey(process.env);
        // The profile is the tunnel's routing table: a surface published under the
        // wrong channel is a surface no connector can reach.
        return Boolean(
            key &&
            isTunnelProfileCurrent(profileText, gatewayChannels(gateway)) &&
            doesLaunchAgentMatch(serviceTemplatePath(paths, label), plist, tunnelLaunchValues(paths, state, launchValues)) &&
            (await dependencies.ready(launchd, label, state.port))
        );
    } catch {
        return false;
    }
}

export async function chatgptTunnelStatus(
    paths: ServicePaths,
    dependencies: ChatgptTunnelDependencies = defaultTunnelDependencies()
): Promise<ChatgptTunnelStatus> {
    const state = stateAt(tunnelStateFile(paths.codexHome));
    const prior = installedState(state);
    const surfaces = mcpGatewaySurfaceStatus(paths, readMcpGatewayState(paths.codexHome));
    // Tunnel facts only. The gateway's surface and grants are published by
    // the canonical get-mcp-catalog operation; the tunnel reports the roles
    // its one surface serves.
    return {
        schema: "autodev-chatgpt-tunnel-v2",
        revision: controlRevision(paths, surfaces.reviewed),
        configured: prior !== null,
        enabled: state?.enabled === true,
        ready: state?.enabled === true && (await isChatgptTunnelHealthy(paths, dependencies)),
        roles: surfaces.roles,
        tunnelId: prior?.tunnelId ?? null
    };
}

/**
Apply an installer mode or an authorized Control API mutation.

Every mutation acts on the tunnel alone. The gateway's published roles and
grants are repository-owned (the canonical role contract, narrowed only by
the installer's private policy file), so no tunnel mutation reconfigures them.
*/
export async function ensureChatgptTunnel(
    paths: ServicePaths,
    mode: ChatgptTunnelMode,
    environment = process.env,
    mutation?: ChatgptTunnelMutation,
    dependencies: ChatgptTunnelDependencies = defaultTunnelDependencies()
): Promise<void> {
    const directory = tunnelDirectory(paths.codexHome);
    const stateFile = tunnelStateFile(paths.codexHome);
    if (mutation) {
        const gateway = readMcpGatewayState(paths.codexHome);
        if (controlRevision(paths, mcpGatewaySurfaceStatus(paths, gateway).reviewed) !== mutation.expectedRevision)
            throw new Error("Tunnel configuration revision conflict");
        if (!installedState(stateAt(stateFile))) throw new Error("Complete initial tunnel installation first");
    }
    if (mode === "reconcile" && !existsSync(stateFile)) return;
    if (dependencies.platform !== "darwin") throw new Error("AutoDev ChatGPT tunnel installation currently requires macOS");
    ensurePrivateDirectory(directory);
    await withInstallLock(directory, () => reconcile(paths, directory, stateFile, mode, environment, mutation, dependencies));
}

function disable(
    paths: ServicePaths,
    stateFile: string,
    prior: InstalledState | null,
    shouldForget: boolean,
    environment: NodeJS.ProcessEnv,
    dependencies: ChatgptTunnelDependencies
): void {
    const launchd = dependencies.launchd(paths.home);
    privateWrite(stateFile, JSON.stringify({ version: 1, enabled: false, prior: prior ?? undefined }, null, 2) + "\n");
    launchd.disable(label);
    launchd.bootout(label);
    rmSync(serviceLaunchAgentPath(paths, label), { force: true });
    // Only local credentials are forgotten. Remote revocation belongs to Platform.
    if (shouldForget && prior) dependencies.deleteKey(environment);
    writeLine("AutoDev ChatGPT tunnel disabled; normal installs will not re-enable it. The MCP gateway keeps serving local clients.");
}

async function reconcile(
    paths: ServicePaths,
    directory: string,
    stateFile: string,
    mode: ChatgptTunnelMode,
    environment: NodeJS.ProcessEnv,
    mutation: ChatgptTunnelMutation | undefined,
    dependencies: ChatgptTunnelDependencies
): Promise<void> {
    const state = stateAt(stateFile);
    const prior = installedState(state);
    if (mode === "disable" || (mode === "reconcile" && state?.enabled === false)) {
        disable(paths, stateFile, prior, mutation?.action === "forget", environment, dependencies);
        return;
    }
    const gateway = readMcpGatewayState(paths.codexHome);
    if (!gateway) throw new Error("The AutoDev MCP gateway is not installed; run pnpm run install:autodev first");
    const launchd = dependencies.launchd(paths.home);
    const target = resolveTunnelTarget(environment, prior, mutation, dependencies);

    const binary = dependencies.tunnelBinary(dependencyEnvironment(environment));
    const launchValues = dependencies.launchValues(paths);
    const node = launchValues.nodeBin;
    const port = servicePort(environment[CHATGPT_TUNNEL_PORT_ENV] ?? prior?.port, defaultPort, CHATGPT_TUNNEL_PORT_ENV);
    if (port === gateway.mcpPort) throw new Error(`${CHATGPT_TUNNEL_PORT_ENV} must differ from the MCP gateway port`);
    const servicePath = serviceSearchPath(paths.home, [node, binary]);
    const cleanEnvironment = { HOME: paths.home, PATH: servicePath };
    const runtimeEnvironment = {
        ...cleanEnvironment,
        [CHATGPT_TUNNEL_API_KEY_ENV]: target.runtimeKey
    };
    const id = await resolveTunnelId({
        directory,
        binary,
        environment,
        prior,
        target,
        cleanEnvironment,
        runtimeEnvironment,
        dependencies
    });
    const context: TunnelContext = {
        paths,
        directory,
        stateFile,
        environment,
        dependencies,
        launchd,
        prior,
        state,
        target,
        binary,
        launchValues,
        node,
        port,
        servicePath,
        cleanEnvironment,
        runtimeEnvironment,
        channels: gatewayChannels(gateway),
        mutation
    };

    if (await isTunnelAlreadyReady(context, id)) {
        writeLine("AutoDev ChatGPT tunnel already ready: " + id);
        return;
    }
    await installTunnel(context, id);
}
async function installTunnel(context: TunnelContext, id: string): Promise<void> {
    const { paths, directory, stateFile, environment, dependencies, launchd, target, binary, launchValues, node, port, servicePath, mutation } =
        context;
    const generation = mkdtempSync(path.join(directory, "generation-"));
    chmodSync(generation, 0o700);
    const profile = path.join(generation, "autodev.yaml");
    const stagedFile = path.join(directory, "staged.json");
    const plistFile = serviceLaunchAgentPath(paths, label);
    const previousPlist = existsSync(plistFile) ? readFileSync(plistFile, "utf8") : "";
    const wasRunning = launchd.isLoaded(label);
    const previousKey = dependencies.readKey(environment);
    const nextState = installedStateSchema.parse({
        generation: path.basename(generation),
        port,
        organizationId: target.organizationId,
        workspaceId: target.workspaceId,
        tunnelId: id,
        binary,
        node,
        servicePath
    });
    const progress: TunnelInstallProgress = {
        stage: "tunnel-client init",
        keyUpdated: false,
        stopped: false,
        committed: false,
        rollbackFailed: false
    };
    try {
        runTunnelClientInit(context, generation, profile, id);
        // The gateway is a separate, already-reconciled service: doctor checks
        // the candidate profile against the live gateway the tunnel will reach.
        progress.stage = "tunnel-client doctor";
        runTunnelClientDoctor(context, profile);

        progress.stage = "keychain store";
        progress.keyUpdated = didStoreTunnelRuntimeKey(context, previousKey, mutation);

        const candidatePlist = path.join(generation, label + ".plist");
        renderLaunchAgent(serviceTemplatePath(paths, label), candidatePlist, tunnelLaunchValues(paths, nextState, launchValues));

        progress.stage = "launchd stop";
        launchd.bootout(label);
        progress.stopped = true;
        progress.stage = "readiness port check";
        if (!dependencies.portFree(port)) throw new Error("Tunnel readiness port is already in use or could not be checked");
        progress.stage = "launchd start";
        privateWrite(stagedFile, JSON.stringify(nextState, null, 2) + "\n");
        privateWrite(plistFile, readFileSync(candidatePlist, "utf8"));
        launchd.enable(label);
        launchd.bootstrap(plistFile);
        progress.stage = "tunnel readiness";
        if (!(await dependencies.wait({ probe: () => dependencies.ready(launchd, label, port), sleep }, 60_000)))
            throw new Error("Tunnel did not become ready");
        privateWrite(stateFile, JSON.stringify({ version: 1, enabled: true, ...nextState }, null, 2) + "\n");
        progress.committed = true;
        writeLine("AutoDev ChatGPT tunnel ready: " + id);
        writeLine("ChatGPT Plugins > Add custom MCP server > Tunnel > AutoDev ChatGPT");
    } catch (error) {
        if (progress.keyUpdated) rollbackTunnelRuntimeKey(context, previousKey);
        if (progress.stopped) {
            try {
                rollbackTunnelService(context, plistFile, previousPlist, wasRunning);
            } catch {
                progress.rollbackFailed = true;
                throw new Error(`ChatGPT tunnel setup (${progress.stage}) and rollback failed; candidate generation retained for recovery`);
            }
        }
        throw new Error(
            `ChatGPT tunnel setup failed (${progress.stage}): ${failureDetail(error)}; previous service configuration retained. Check tunnel diagnostics and ${path.join(directory, "stderr.log")}`,
            { cause: error }
        );
    } finally {
        rmSync(stagedFile, { force: true });
        if (!progress.committed && !progress.rollbackFailed) rmSync(generation, { recursive: true, force: true });
    }
    // A previous generation is not needed after the new one is ready.
    const previousGeneration = context.prior?.generation;
    if (previousGeneration && previousGeneration !== nextState.generation)
        rmSync(path.join(directory, previousGeneration), {
            recursive: true,
            force: true
        });
}

/*
The organization, workspace and credential one reconcile step works with.
*/
interface TunnelTarget {
    organizationId: string;
    workspaceId: string;
    adminKey: string | undefined;
    runtimeKey: string;
}

/*
The facts every install step shares: what the tunnel owns, where it runs and
which dependency surface performs each step.
*/
interface TunnelContext {
    paths: ServicePaths;
    directory: string;
    stateFile: string;
    environment: NodeJS.ProcessEnv;
    dependencies: ChatgptTunnelDependencies;
    launchd: ReturnType<ChatgptTunnelDependencies["launchd"]>;
    prior: InstalledState | null;
    state: TunnelState | null;
    target: TunnelTarget;
    binary: string;
    launchValues: LaunchAgentValues;
    node: string;
    port: number;
    servicePath: string;
    cleanEnvironment: Record<string, string>;
    runtimeEnvironment: Record<string, string>;
    channels: { channel: string; url: string }[];
    mutation: ChatgptTunnelMutation | undefined;
}

/*
The install's own progress: the step that failed and the rollbacks a failure
has to undo.
*/
interface TunnelInstallProgress {
    stage: string;
    keyUpdated: boolean;
    stopped: boolean;
    committed: boolean;
    rollbackFailed: boolean;
}

function resolveTunnelTarget(
    environment: NodeJS.ProcessEnv,
    prior: InstalledState | null,
    mutation: ChatgptTunnelMutation | undefined,
    dependencies: ChatgptTunnelDependencies
): TunnelTarget {
    const organizationId = environment.AUTODEV_CHATGPT_ORGANIZATION_ID?.trim() || prior?.organizationId;
    const workspaceId = environment.AUTODEV_CHATGPT_WORKSPACE_ID?.trim() || prior?.workspaceId;
    if (!organizationId || !workspaceId)
        throw new Error("Set AUTODEV_CHATGPT_ORGANIZATION_ID and AUTODEV_CHATGPT_WORKSPACE_ID to verify tunnel scope");
    const adminKey = environment.OPENAI_ADMIN_KEY?.trim() || undefined;
    const runtimeKey =
        (mutation?.action === "rotate" ? mutation.runtimeKey : undefined) ||
        environment[CHATGPT_TUNNEL_API_KEY_ENV]?.trim() ||
        dependencies.readKey(environment) ||
        "";
    validateRuntimeKey(runtimeKey, adminKey);
    return { organizationId, workspaceId, adminKey, runtimeKey };
}

/*
The remote tunnel identity one reconcile step installs or adopts.
*/
interface TunnelIdentityRequest {
    directory: string;
    binary: string;
    environment: NodeJS.ProcessEnv;
    prior: InstalledState | null;
    target: TunnelTarget;
    cleanEnvironment: Record<string, string>;
    runtimeEnvironment: Record<string, string>;
    dependencies: ChatgptTunnelDependencies;
}

async function resolveTunnelId(request: TunnelIdentityRequest): Promise<string> {
    const { directory, binary, environment, prior, target, cleanEnvironment, runtimeEnvironment, dependencies } = request;
    const idFile = path.join(directory, "tunnel-id");
    const existingId = environment.CONTROL_PLANE_TUNNEL_ID?.trim() || prior?.tunnelId || privateRead(idFile);
    const id =
        existingId ||
        dependencies.create(
            binary,
            { ...cleanEnvironment, ...(target.adminKey && { OPENAI_ADMIN_KEY: target.adminKey }) },
            target.organizationId,
            target.workspaceId
        );
    if (!TUNNEL_ID_PATTERN.test(id)) throw new Error("Invalid tunnel ID");
    // Save newly created remote identity before further steps; never overwrite
    // a working tunnel ID with an unverified user-supplied replacement.
    if (!existingId) privateWrite(idFile, id + "\n");
    // Newly created metadata can take up to 30 seconds to propagate. Retry
    // only explicit transient not-found responses, not permission failures.
    const metadata = await awaitTunnelMetadata(binary, id, runtimeEnvironment, Boolean(existingId), dependencies);
    if (!metadata) throw new Error("New tunnel metadata did not become available");
    assertTunnelScope(metadata, id, target.organizationId, target.workspaceId);
    return id;
}

async function awaitTunnelMetadata(
    binary: string,
    id: string,
    runtimeEnvironment: Record<string, string>,
    isExisting: boolean,
    dependencies: ChatgptTunnelDependencies
): Promise<ReturnType<typeof tunnelMetadata> | null> {
    const observation: { metadata?: ReturnType<typeof tunnelMetadata> } = {};
    const ready = await dependencies.wait(
        {
            sleep,
            probe: () => {
                try {
                    observation.metadata = dependencies.metadata(binary, ["get", id], runtimeEnvironment);
                    return Promise.resolve(true);
                } catch (error) {
                    if (!isExisting && error instanceof TunnelMetadataError && error.isTransient) return Promise.resolve(false);
                    throw error;
                }
            }
        },
        45_000
    );
    return ready && observation.metadata ? observation.metadata : null;
}

async function isTunnelAlreadyReady(context: TunnelContext, id: string): Promise<boolean> {
    const { prior, state, target, port, binary, node, servicePath, environment, dependencies, paths } = context;
    return Boolean(
        prior &&
        state?.enabled &&
        prior.port === port &&
        prior.tunnelId === id &&
        prior.organizationId === target.organizationId &&
        prior.workspaceId === target.workspaceId &&
        prior.binary === binary &&
        prior.node === node &&
        prior.servicePath === servicePath &&
        dependencies.readKey(environment) === target.runtimeKey &&
        (await isChatgptTunnelHealthy(paths, dependencies))
    );
}

function runTunnelClientInit(context: TunnelContext, generation: string, profile: string, id: string): void {
    const { binary, cleanEnvironment, channels, port, dependencies } = context;
    dependencies.run(
        binary,
        [
            "init",
            "--sample",
            "sample_mcp_remote_no_auth",
            "--profile",
            "autodev",
            "--profile-dir",
            generation,
            "--tunnel-id",
            id,
            "--control-plane-api-key-ref",
            CHATGPT_TUNNEL_API_KEY_REF,
            "--mcp-server-url",
            channels[0]!.url,
            "--health-listen-addr",
            `127.0.0.1:${port}`
        ],
        { env: cleanEnvironment, timeoutMs: 30_000 }
    );
    privateWrite(profile, withTunnelProfileChannels(readFileSync(profile, "utf8"), channels));
    chmodSync(profile, 0o600);
}

function runTunnelClientDoctor(context: TunnelContext, profile: string): void {
    const { binary, runtimeEnvironment, channels, dependencies, paths } = context;
    const { headerFile } = mcpGatewayAuthPaths(paths.codexHome);
    dependencies.run(
        binary,
        [
            "doctor",
            "--profile-file",
            profile,
            "--health.listen-addr",
            "127.0.0.1:0",
            ...channels.flatMap((entry) => ["--mcp.server-url", `url=${entry.url},channel=${entry.channel}`]),
            "--mcp.oauth-discovery=disabled",
            "--explain"
        ],
        {
            env: {
                ...runtimeEnvironment,
                ...tunnelClientMcpEnvironment(headerFile)
            },
            timeoutMs: 60_000
        }
    );
}

function didStoreTunnelRuntimeKey(context: TunnelContext, previousKey: string | null, mutation: ChatgptTunnelMutation | undefined): boolean {
    const { dependencies, environment, target } = context;
    if (previousKey && mutation?.action !== "rotate") return false;
    dependencies.writeKey(target.runtimeKey, environment);
    if (dependencies.readKey(environment) !== target.runtimeKey) throw new Error("Keychain verification failed for ChatGPT tunnel credential");
    return true;
}

function rollbackTunnelRuntimeKey(context: TunnelContext, previousKey: string | null): void {
    const { dependencies, environment } = context;
    try {
        if (previousKey) dependencies.writeKey(previousKey, environment);
        else dependencies.deleteKey(environment);
    } catch {
        /*
        best effort rollback
        */
    }
}

function rollbackTunnelService(context: TunnelContext, plistFile: string, previousPlist: string, wasRunning: boolean): void {
    const { launchd } = context;
    launchd.bootout(label);
    if (previousPlist) {
        privateWrite(plistFile, previousPlist);
        if (wasRunning) {
            launchd.enable(label);
            launchd.bootstrap(plistFile);
        } else launchd.disable(label);
    } else {
        rmSync(plistFile, { force: true });
        launchd.disable(label);
    }
}

/**
Run `tunnel-client` against the live gateway with the Keychain credential.
*/
export interface ChatgptTunnelDaemonOptions {
    environment?: NodeJS.ProcessEnv;
    dependencies?: {
        readKey?: (environment: NodeJS.ProcessEnv) => string | null;
        spawnProcess?: typeof spawn;
        waitForGateway?: (mcpPort: number) => Promise<boolean>;
    };
}

export async function runChatgptTunnelDaemon(paths: ServicePaths, options: ChatgptTunnelDaemonOptions = {}): Promise<number> {
    const environment = options.environment ?? process.env;
    const dependencies = options.dependencies ?? {};
    const directory = tunnelDirectory(paths.codexHome);
    const stagedRaw = privateRead(path.join(directory, "staged.json"));
    const state = stagedRaw
        ? {
              enabled: true as const,
              ...installedStateSchema.parse(JSON.parse(stagedRaw))
          }
        : stateAt(tunnelStateFile(paths.codexHome));
    if (!state?.enabled) {
        process.stderr.write("AutoDev ChatGPT tunnel is disabled or not configured\n");
        return 1;
    }
    const gateway = readMcpGatewayState(paths.codexHome);
    const profile = path.join(generationPath(directory, state.generation), "autodev.yaml");
    const { headerFile } = mcpGatewayAuthPaths(paths.codexHome);
    if (!gateway || !existsSync(profile) || !privateRead(headerFile)) {
        process.stderr.write("AutoDev ChatGPT tunnel profile or MCP gateway auth files are missing\n");
        return 1;
    }
    const runtimeKey =
        environment[CHATGPT_TUNNEL_API_KEY_ENV]?.trim() ||
        (dependencies.readKey ?? ((keyEnvironment: NodeJS.ProcessEnv) => readKeychainSecret(CHATGPT_TUNNEL_API_KEY_ENV, keyEnvironment)))(
            environment
        );
    if (!runtimeKey) {
        process.stderr.write(
            "AutoDev ChatGPT tunnel runtime key is unavailable in macOS Keychain; rerun scripts/install.sh --enable-chatgpt-tunnel\n"
        );
        return 1;
    }
    if (!(await (dependencies.waitForGateway ?? didWaitForMcpGateway)(gateway.mcpPort))) {
        process.stderr.write("AutoDev MCP gateway is not ready\n");
        return 1;
    }
    const tunnel = (dependencies.spawnProcess ?? spawn)(state.binary, ["run", "--profile-file", profile], {
        cwd: directory,
        env: {
            HOME: paths.home,
            PATH: state.servicePath,
            MCP_FORWARD_TRACE_CONTEXT: "true",
            ...tunnelClientMcpEnvironment(headerFile),
            [CHATGPT_TUNNEL_API_KEY_ENV]: runtimeKey
        },
        stdio: "inherit"
    });
    return superviseChild(tunnel, "tunnel-client");
}

function isChatgptTunnelMode(mode: string | undefined): mode is "reconcile" | "enable" | "disable" {
    switch (mode) {
        case "reconcile":
        case "enable":
        case "disable": {
            return true;
        }
        default: {
            return false;
        }
    }
}

/*
The mode and the install paths the entry point runs with.
*/
interface TunnelEntryArguments {
    mode: string | undefined;
    paths: ServicePaths;
}

function readEntryArguments(): TunnelEntryArguments {
    const [mode, repositoryRoot, home, codexHome] = process.argv.slice(2);
    if (!repositoryRoot || !home || !codexHome) throw new Error("Expected tunnel mode and install paths");
    return { mode, paths: { repositoryRoot, home, codexHome } };
}

async function runEntryPoint(): Promise<void> {
    const { mode, paths } = readEntryArguments();
    if (mode === "control") {
        // The authorized Control API passes mutations via stdin, never argv or logs.
        try {
            const mutation = chatgptTunnelMutationSchema.parse(JSON.parse(readFileSync(0, "utf8")));
            await ensureChatgptTunnel(
                paths,
                mutation.action === "disable" || mutation.action === "forget" ? "disable" : "enable",
                dependencyEnvironment(process.env),
                mutation
            );
        } catch {
            process.stderr.write("ChatGPT tunnel mutation refused or failed; reload status before retrying\n");
            process.exitCode = 1;
        }
    } else if (mode === "run") {
        process.exitCode = await runChatgptTunnelDaemon(paths);
    } else if (mode === "check") {
        process.exitCode = (await isChatgptTunnelHealthy(paths)) ? 0 : 1;
    } else if (isChatgptTunnelMode(mode)) {
        try {
            await ensureChatgptTunnel(paths, mode);
        } catch (error) {
            // Only locally constructed errors are printed; subprocess failures may contain sensitive output.
            const isSafe = error instanceof Error && !("stdout" in error) && !("stderr" in error) && !(error instanceof z.ZodError);
            process.stderr.write((isSafe ? error.message : "ChatGPT tunnel setup failed; inspect local configuration") + "\n");
            process.exitCode = 1;
        }
    } else throw new Error("Invalid ChatGPT tunnel mode");
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
