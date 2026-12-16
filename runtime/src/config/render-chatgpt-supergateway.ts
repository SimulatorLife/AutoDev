import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { isPathWithin, parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import {
    CHATGPT_MCP_POOL_PORT_ENV,
    CHATGPT_MCP_POOL_TOKEN_ENV,
    type ChatgptBackendPoolConfig,
    chatgptBackendPoolConfigSchema,
    chatgptSurfaceServerKey,
    type PooledBackendSpec
} from "../mcp/chatgpt-backend-pool.ts";
import { WORKSPACE_CONTROL_SERVER, WORKSPACE_CONTROL_TOOLS } from "../mcp/workspace-control.ts";
import { WORKSPACE_GOAL_SERVER, WORKSPACE_GOAL_TOOL_NAMES } from "../operations/workspace-goals.ts";
import { hasRoleContract, roleContract } from "../shared/execution-contract.ts";
import { pnpmHome } from "../shared/managed-toolchain.ts";
import { compareStrings } from "../shared/sorting.ts";
import {
    MCP_FILESYSTEM_READ_ONLY_ENV,
    MCP_SERVER_COCOINDEX,
    MCP_SERVER_CODEGRAPHCONTEXT,
    MCP_SERVER_COMMANDS,
    MCP_SERVER_FILESYSTEM,
    MCP_SERVER_LSP,
    MCP_SERVER_XACPX
} from "../shared/tool-names.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";

/**
The variable carrying the XACPX delegation coordinator identity to `xacpx
mcp-stdio` (the launcher turns it into `--coordinator-session`).
*/
const XACPX_COORDINATOR_SESSION_ENV = "AUTODEV_XACPX_COORDINATOR_SESSION";

type Catalogue = Record<string, Record<string, unknown>>;

export const CANONICAL_CHATGPT_POLICY_RELATIVE = path.join(".rulesync", "permissions.jsonc");
export const CANONICAL_EXECUTION_CONTRACT_RELATIVE = path.join("config", "execution-contract.json");
export const DEFAULT_CHATGPT_ROLE = "orchestrator" as const;

const identifier = z.string().regex(/^[a-zA-Z0-9_-]+$/u);
const toolIdentifier = z.string().regex(/^[a-zA-Z0-9_.-]+$/u);
export const chatgptGrantsSchema = z.record(identifier, z.array(toolIdentifier).min(1));

const SERVER_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/u;
const ENV_VARIABLE_PATTERN = /^[A-Z0-9_]+$/u;
const ENV_PLACEHOLDER_PATTERN = /^\$\{[A-Z0-9_]+\}$/u;

export function resolveChatgptRole(role?: string | null): string {
    const normalized = role?.trim().toLowerCase() || DEFAULT_CHATGPT_ROLE;
    if (!hasRoleContract(normalized)) {
        throw new Error(`Unknown AutoDev agent role for ChatGPT: ${normalized}`);
    }
    return normalized;
}

export interface RulesyncExternalMcpPermissions {
    readonly allowedServers: Set<string>;
    readonly deniedServers: Set<string>;
    readonly allowedTools: Record<string, string[]>;
    readonly deniedTools: Record<string, Set<string>>;
}
// Every gateway member is a backend-pool route.
const streamableHttpServerSchema = z
    .object({
        url: z.string().min(1),
        type: z.literal("streamableHttp"),
        oauth2Bearer: z.string().min(1),
        toolPrefix: identifier,
        tools: z.array(toolIdentifier).min(1)
    })
    .strict();
const gatewayServerSchema = streamableHttpServerSchema;
/**
One path segment of a published MCP surface.
*/
const ROLE_SURFACE_SEGMENT_PATTERN = /^[a-zA-Z0-9_-]+$/u;

/**
Whether a path is a role surface path: one or more `/segment` parts, each
with a non-empty segment.
*/
function isChatgptRoleSurfacePath(value: string): boolean {
    if (!value.startsWith("/")) return false;
    return value
        .slice(1)
        .split("/")
        .every((segment) => ROLE_SURFACE_SEGMENT_PATTERN.test(segment));
}

const chatgptRoleSurfaceSchema = z
    .object({
        path: z.string().refine(isChatgptRoleSurfacePath),
        outputTransport: z.literal("streamableHttp"),
        streamableHttpPath: z.literal("/mcp"),
        stateful: z.literal(true),
        sessionTimeout: z.number().int().min(1).optional(),
        apiKeyFile: z.string().min(1),
        mcpServers: z.record(identifier, gatewayServerSchema)
    })
    .strict();
/**
One role's server for local clients, at `/local/<role>/<server>`: a single
pool route under the server's own identity, so local clients keep canonical
server and tool names. It accepts only the local key, which the ChatGPT tunnel
never holds, and every call must carry a session grant.
*/
const localServerSurfaceSchema = z
    .object({
        path: z.string().regex(/^\/local\/[a-z0-9-]+\/[a-zA-Z0-9_-]+$/u),
        url: z.string().min(1),
        type: z.literal("streamableHttp"),
        oauth2Bearer: z.string().min(1),
        outputTransport: z.literal("streamableHttp"),
        streamableHttpPath: z.literal("/mcp"),
        stateful: z.literal(true),
        apiKeyFile: z.string().min(1)
    })
    .strict();
export const DEFAULT_CHATGPT_MCP_PORT = 3312;
/**
Bound idle stateful sessions (Supergateway defaults to 30m) because external
clients such as ChatGPT open a fresh session per tool call without DELETE.
Supergateway's SessionAccessCounter starts this countdown only after all
in-flight HTTP responses finish, so active long-running calls are unaffected.
*/
export const DEFAULT_CHATGPT_SESSION_TIMEOUT_MS = 60_000;

export const supergatewayConfigSchema = z
    .object({
        host: z.literal("127.0.0.1"),
        port: z.number().int().min(1024).max(65_535),
        logLevel: z.literal("none"),
        logFormat: z.literal("json"),
        healthEndpoint: z.tuple([z.literal("/readyz")]),
        mcpServers: z.record(identifier, z.union([chatgptRoleSurfaceSchema, localServerSurfaceSchema]))
    })
    .strict();
export type ChatgptSupergatewayConfig = z.infer<typeof supergatewayConfigSchema>;
export interface ChatgptSupergatewayHttpOptions {
    port: number;
    apiKeyFile: string;
    sessionTimeout?: number;
}

/**
The role surfaces local clients reach with session grants: each role's full
authorized grants, served in whatever workspace a grant names.
*/
export interface LocalGatewaySurfaces {
    readonly roles: ChatgptRoleSurface[];
    /**
  The local-only key file every local surface requires.
  */
    readonly apiKeyFile: string;
}

/**
The pooled route that serves one role's server to local clients.
*/
export function localPoolServerKey(role: string, server: string): string {
    return `local.${role}.${server}`;
}

/**
The gateway path of one role's server for local clients.
*/
function localSurfacePath(role: string, server: string): string {
    return `/local/${role}/${server}`;
}

export function localSurfaceName(role: string, server: string): string {
    return `local-${role}-${server}`;
}

export function qualifiedToolNames(config: ChatgptSupergatewayConfig): string[] {
    return [
        ...new Set(
            Object.values(config.mcpServers)
                .flatMap((surface) => ("mcpServers" in surface ? Object.values(surface.mcpServers) : []))
                .flatMap(({ toolPrefix, tools }) => tools.map((tool) => toolPrefix + tool))
        )
    ].sort(compareStrings);
}

// Workspace selection is a gateway lifecycle capability of a role with
// effective workspace-dependent grants, not a second execution permission.
const WORKSPACE_DEPENDENT_SERVERS: ReadonlySet<string> = new Set([
    MCP_SERVER_FILESYSTEM,
    MCP_SERVER_COMMANDS,
    MCP_SERVER_LSP,
    MCP_SERVER_COCOINDEX,
    MCP_SERVER_CODEGRAPHCONTEXT,
    MCP_SERVER_XACPX
]);

function hasWorkspaceDependentGrant(entries: readonly ValidatedExternalServer[]): boolean {
    return entries.some((entry) => entry.poolSpec.kind === "stdio" && WORKSPACE_DEPENDENT_SERVERS.has(entry.name));
}

function workspaceControlEntry(role: string, entries: readonly ValidatedExternalServer[]): ValidatedExternalServer | null {
    if (!hasWorkspaceDependentGrant(entries)) return null;
    if (entries.some((entry) => entry.name === WORKSPACE_CONTROL_SERVER || entry.toolPrefix === WORKSPACE_CONTROL_SERVER + "__")) {
        throw new Error("Reserved gateway workspace lifecycle namespace");
    }
    return {
        name: WORKSPACE_CONTROL_SERVER,
        toolPrefix: WORKSPACE_CONTROL_SERVER + "__",
        tools: [...WORKSPACE_CONTROL_TOOLS],
        poolSpec: {
            kind: "workspace-control",
            server: WORKSPACE_CONTROL_SERVER,
            role,
            tools: [...WORKSPACE_CONTROL_TOOLS]
        }
    };
}

function workspaceGoalEntry(role: string, entries: readonly ValidatedExternalServer[]): ValidatedExternalServer | null {
    if (!hasWorkspaceDependentGrant(entries)) return null;
    const toolPrefix = WORKSPACE_GOAL_SERVER.replaceAll("-", "_") + "__";
    if (entries.some((entry) => entry.name === WORKSPACE_GOAL_SERVER || entry.toolPrefix === toolPrefix)) {
        throw new Error("Reserved gateway workspace goal namespace");
    }
    return {
        name: WORKSPACE_GOAL_SERVER,
        toolPrefix,
        tools: [...WORKSPACE_GOAL_TOOL_NAMES],
        poolSpec: {
            kind: "workspace-goals",
            server: WORKSPACE_GOAL_SERVER,
            role,
            tools: [...WORKSPACE_GOAL_TOOL_NAMES]
        }
    };
}

interface ValidatedExternalServer {
    readonly name: string;
    readonly toolPrefix: string;
    readonly tools: string[];
    readonly poolSpec: PooledBackendSpec;
}

/**
One role's published MCP surface.

`grants` are the role's authorized grants and `reviewed` the policy they may
not exceed. Both are the role's own, so each surface enforces exactly that
role's contract and never another role's.
*/
export interface ChatgptRoleSurface {
    readonly role: string;
    readonly grants: unknown;
    readonly reviewed: unknown;
}

/**
Builds the confined backend command for one role's MCP server.
*/
export type ChatgptConfinedBackend = (server: string, role: string) => { command: string; args: string[] };

/**
Claim a server's tool namespace, refusing a namespace or tool name that
collides with another server's.
*/
function claimToolNamespace(name: string, uniqueTools: string[], prefixes: Set<string>, qualified: Set<string>): string {
    const toolPrefix = name.replaceAll("-", "_") + "__";
    if (prefixes.has(toolPrefix)) throw new Error(`Colliding MCP namespace: ${name}`);
    prefixes.add(toolPrefix);
    for (const tool of uniqueTools) {
        const fullName = toolPrefix + tool;
        if (fullName.length > 64) throw new Error(`ChatGPT MCP tool name exceeds 64 characters: ${name}`);
        if (qualified.has(fullName)) throw new Error(`Colliding MCP qualified tool name: ${fullName}`);
        qualified.add(fullName);
    }
    return toolPrefix;
}

/**
The pooled backend of a stdio MCP server, confined to the admitted workspace.
*/
function resolveStdioExternalServer(
    name: string,
    descriptor: Record<string, unknown>,
    workspace: string,
    role: string,
    uniqueTools: string[],
    toolPrefix: string,
    confinedBackend: ChatgptConfinedBackend | undefined
): ValidatedExternalServer {
    if (
        typeof descriptor.command !== "string" ||
        !descriptor.command.trim() ||
        descriptor.bearer_token_env_var !== undefined ||
        descriptor.http_headers !== undefined
    )
        throw new Error(`Unsupported external MCP transport or credentials: ${name}`);
    const arguments_ = descriptor.args ?? [];
    if (!Array.isArray(arguments_) || !arguments_.every((argument): argument is string => typeof argument === "string"))
        throw new Error(`Invalid MCP arguments: ${name}`);
    if (descriptor.cwd !== undefined && descriptor.cwd !== workspace) throw new Error(`MCP cwd does not match the selected workspace: ${name}`);

    const backend = confinedBackend?.(name, role) ?? {
        command: descriptor.command,
        args: arguments_
    };
    return {
        name,
        toolPrefix,
        tools: uniqueTools,
        poolSpec: {
            kind: "stdio",
            server: name,
            command: backend.command,
            args: backend.args,
            cwd: workspace,
            tools: uniqueTools,
            env: chatgptRoleEnvironment(role, workspace),
            // Delegation acts for one ChatGPT conversation: each conversation
            // gets its own coordinator, so it can see and steer only the
            // children it delegated.
            ...(name === MCP_SERVER_XACPX && {
                conversationScopedEnv: XACPX_COORDINATOR_SESSION_ENV
            })
        }
    };
}

/**
The pooled backend of a remote MCP server, shared by every role that grants it.
*/
function resolveRemoteExternalServer(
    name: string,
    descriptor: Record<string, unknown>,
    role: string,
    uniqueTools: string[],
    toolPrefix: string
): ValidatedExternalServer {
    if (descriptor.command !== undefined || !isApprovedRemoteUrl(descriptor.url))
        throw new Error(`Unsupported external MCP transport or credentials: ${name}`);
    const bearerVariable = descriptor.bearer_token_env_var;
    if (bearerVariable !== undefined && (typeof bearerVariable !== "string" || !ENV_VARIABLE_PATTERN.test(bearerVariable)))
        throw new Error(`Unsupported external MCP transport or credentials: ${name}`);
    const httpHeaders = descriptor.http_headers;
    if (httpHeaders !== undefined && !isApprovedHeaderTemplates(httpHeaders))
        throw new Error(`Unsupported external MCP transport or credentials: ${name}`);
    return {
        name,
        toolPrefix,
        tools: uniqueTools,
        poolSpec: {
            kind: "remote",
            role,
            server: name,
            url: descriptor.url,
            ...(bearerVariable !== undefined && {
                bearer_token_env_var: bearerVariable
            }),
            ...(httpHeaders !== undefined && { http_headers: httpHeaders }),
            tools: uniqueTools
        }
    };
}

function resolveValidatedExternalServers(
    catalogue: Catalogue,
    grants: unknown,
    workspace: string,
    reviewedGrants: unknown,
    confinedBackend?: ChatgptConfinedBackend,
    role: string = DEFAULT_CHATGPT_ROLE
): ValidatedExternalServer[] {
    if (!path.isAbsolute(workspace)) throw new Error("ChatGPT MCP workspace must be absolute");
    const reviewed = chatgptGrantsSchema.safeParse(reviewedGrants);
    if (!reviewed.success) throw new Error("Invalid reviewed ChatGPT MCP policy");
    const desired = chatgptGrantsSchema.safeParse(grants);
    if (!desired.success) throw new Error("Explicit tool grants required; wildcards are not allowed");
    const approved = reviewed.data;
    const resolved: ValidatedExternalServer[] = [];
    const prefixes = new Set<string>();
    const qualified = new Set<string>();
    for (const [name, tools] of Object.entries(desired.data)) {
        if (!SERVER_NAME_PATTERN.test(name) || !Object.hasOwn(catalogue, name)) throw new Error(`Unknown MCP declaration: ${name}`);
        const allowedByPolicy = Object.hasOwn(approved, name) ? approved[name] : undefined;
        if (!Array.isArray(allowedByPolicy) || tools.some((tool) => !allowedByPolicy.includes(tool)))
            throw new Error(`MCP grant exceeds the authorized role policy: ${name}`);
        const descriptor = catalogue[name]!;
        if (descriptor.env !== undefined) throw new Error(`Unsupported external MCP transport or credentials: ${name}`);

        const uniqueTools = [...new Set(tools)];
        const toolPrefix = claimToolNamespace(name, uniqueTools, prefixes, qualified);

        resolved.push(
            descriptor.url === undefined
                ? resolveStdioExternalServer(name, descriptor, workspace, role, uniqueTools, toolPrefix, confinedBackend)
                : resolveRemoteExternalServer(name, descriptor, role, uniqueTools, toolPrefix)
        );
    }
    if (resolved.length === 0) throw new Error(`No MCP tools granted to ChatGPT for role '${role}'`);
    return resolved;
}

/**
The name and path of the one surface ChatGPT reaches, at `/chatgpt/mcp`.
*/
export const CHATGPT_SURFACE_NAME = "chatgpt";
export const CHATGPT_SURFACE_PATH = "/chatgpt";

/**
Each published role's validated servers, its workspace control included.
*/
function resolveRoleSurfaces(
    catalogue: Catalogue,
    surfaces: readonly ChatgptRoleSurface[],
    workspace: string,
    confinedBackend: ChatgptConfinedBackend | undefined
): { role: string; resolved: ValidatedExternalServer[] }[] {
    return surfaces.map((surface) => {
        const resolved = resolveValidatedExternalServers(catalogue, surface.grants, workspace, surface.reviewed, confinedBackend, surface.role);
        const control = workspaceControlEntry(surface.role, resolved);
        if (control) {
            resolved.push(control);
            const goals = workspaceGoalEntry(surface.role, resolved);
            if (goals) resolved.push(goals);
        }
        return { role: surface.role, resolved };
    });
}

/**
Render the private loopback backend-pool manifest paired with pooled
Supergateway configs. Contains only role-approved commands/URLs and env var
references — never literal credentials.

Each published role gets its own pooled backends, so a role's tool
allowlist and its role-scoped environment are enforced independently of every
other role sharing the gateway. The manifest's `surface` names, per server,
each role's backend behind the one ChatGPT surface.
*/
export function renderChatgptBackendPoolConfig(
    catalogue: Catalogue,
    surfaces: ChatgptRoleSurface[],
    workspace: string,
    confinedBackend?: ChatgptConfinedBackend,
    local?: LocalGatewaySurfaces
): string {
    const servers: ChatgptBackendPoolConfig["servers"] = {};
    const localRoles = local?.roles ?? [];
    for (const surface of localRoles) {
        const surfaceServers = resolveValidatedExternalServers(catalogue, surface.grants, workspace, surface.reviewed, confinedBackend, surface.role);
        for (const entry of surfaceServers) {
            // A local backend is provisioned per admitted workspace; a remote one
            // has no workspace and is shared.
            servers[localPoolServerKey(surface.role, entry.name)] =
                entry.poolSpec.kind === "stdio"
                    ? {
                          kind: "admitted",
                          role: surface.role,
                          server: entry.name,
                          tools: entry.tools
                      }
                    : entry.poolSpec;
        }
    }
    const shared: NonNullable<ChatgptBackendPoolConfig["surface"]> = { primaryRole: surfaces[0]?.role ?? DEFAULT_CHATGPT_ROLE, servers: {} };
    for (const { role, resolved } of resolveRoleSurfaces(catalogue, surfaces, workspace, confinedBackend)) {
        for (const entry of resolved) {
            (shared.servers[entry.name] ??= {})[role] = chatgptPoolServerKey(role, entry.name);
            // Every workspace-dependent external backend is provisioned dynamically
            // from an operator-authorized conversation grant, never from the static
            // install-time workspace. Remote servers have no workspace and stay shared.
            servers[chatgptPoolServerKey(role, entry.name)] =
                entry.poolSpec.kind === "stdio"
                    ? {
                          kind: "external-admitted",
                          role,
                          server: entry.name,
                          tools: entry.tools
                      }
                    : entry.poolSpec;
        }
    }
    const manifest: ChatgptBackendPoolConfig = chatgptBackendPoolConfigSchema.parse({
        version: 1,
        ...(surfaces.length > 0 && { surface: shared }),
        servers
    });
    return JSON.stringify(manifest, null, 2) + "\n";
}

/**
The pooled backend key that carries one role's instance of one MCP server.
*/
export function chatgptPoolServerKey(role: string, server: string): string {
    return `${role}.${server}`;
}

/**
AutoDev owns grants, workspace scope, loopback binding and local auth.
Supergateway owns Streamable HTTP sessions, discovery, namespacing, dispatch and process lifecycle.

ChatGPT reaches one surface, at `/chatgpt/mcp`, listing the union of the
published roles' tools. The pool runs each call as the role its conversation
is bound to, so a conversation still reaches only its role's contracted
tools.
*/
export function renderChatgptSupergatewayConfig(
    catalogue: Catalogue,
    surfaces: ChatgptRoleSurface[],
    workspace: string,
    http: ChatgptSupergatewayHttpOptions,
    confinedBackend?: ChatgptConfinedBackend,
    local?: LocalGatewaySurfaces
): string {
    if (!path.isAbsolute(workspace)) throw new Error("ChatGPT MCP workspace must be absolute");
    if (local && !path.isAbsolute(local.apiKeyFile)) throw new Error("Local gateway API key file must be absolute");
    if (!Number.isSafeInteger(http.port) || http.port < 1024 || http.port > 65_535)
        throw new Error("ChatGPT Supergateway port must be an integer from 1024 to 65535");
    if (!path.isAbsolute(http.apiKeyFile)) throw new Error("ChatGPT Supergateway API key file must be absolute");
    if (surfaces.length === 0) throw new Error("No ChatGPT MCP role surface to publish");
    // One app reaches every role: each server lists the union of its roles'
    // tools, and the pool runs each call as its conversation's role.
    const union = new Map<string, { toolPrefix: string; tools: Set<string> }>();
    for (const { resolved } of resolveRoleSurfaces(catalogue, surfaces, workspace, confinedBackend)) {
        for (const entry of resolved) {
            const member = union.get(entry.name) ?? { toolPrefix: entry.toolPrefix, tools: new Set<string>() };
            for (const tool of entry.tools) member.tools.add(tool);
            union.set(entry.name, member);
        }
    }
    const published = {
        [CHATGPT_SURFACE_NAME]: {
            path: CHATGPT_SURFACE_PATH,
            outputTransport: "streamableHttp" as const,
            streamableHttpPath: "/mcp" as const,
            stateful: true as const,
            ...(http.sessionTimeout !== undefined && {
                sessionTimeout: http.sessionTimeout
            }),
            apiKeyFile: escapeInterpolation(http.apiKeyFile),
            mcpServers: Object.fromEntries(
                Array.from(union, ([name, member]) => [
                    name,
                    {
                        url: `http://127.0.0.1:\${${CHATGPT_MCP_POOL_PORT_ENV}}/mcp/${chatgptSurfaceServerKey(name)}`,
                        type: "streamableHttp" as const,
                        oauth2Bearer: `\${${CHATGPT_MCP_POOL_TOKEN_ENV}}`,
                        toolPrefix: member.toolPrefix,
                        tools: [...member.tools]
                    }
                ])
            )
        }
    };

    return (
        JSON.stringify(
            supergatewayConfigSchema.parse({
                host: "127.0.0.1",
                port: http.port,
                logLevel: "none",
                logFormat: "json",
                healthEndpoint: ["/readyz"],
                mcpServers: {
                    ...published,
                    ...localSurfaces(catalogue, workspace, local, confinedBackend)
                }
            }),
            null,
            2
        ) + "\n"
    );
}

function localSurfaces(
    catalogue: Catalogue,
    workspace: string,
    local: LocalGatewaySurfaces | undefined,
    confinedBackend: ChatgptConfinedBackend | undefined
): Record<string, z.infer<typeof localServerSurfaceSchema>> {
    const entries: Array<[string, z.infer<typeof localServerSurfaceSchema>]> = [];
    const localRoles = local?.roles ?? [];
    for (const surface of localRoles) {
        const surfaceServers = resolveValidatedExternalServers(catalogue, surface.grants, workspace, surface.reviewed, confinedBackend, surface.role);
        for (const entry of surfaceServers) {
            entries.push([
                localSurfaceName(surface.role, entry.name),
                {
                    path: localSurfacePath(surface.role, entry.name),
                    url: `http://127.0.0.1:\${${CHATGPT_MCP_POOL_PORT_ENV}}/mcp/${localPoolServerKey(surface.role, entry.name)}`,
                    type: "streamableHttp",
                    oauth2Bearer: `\${${CHATGPT_MCP_POOL_TOKEN_ENV}}`,
                    outputTransport: "streamableHttp",
                    streamableHttpPath: "/mcp",
                    stateful: true,
                    apiKeyFile: escapeInterpolation(local!.apiKeyFile)
                }
            ]);
        }
    }
    return Object.fromEntries(entries);
}

function escapeInterpolation(value: string): string {
    return value.replaceAll("$", () => "$$");
}

export function isApprovedRemoteUrl(rawUrl: unknown): rawUrl is string {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
    try {
        const parsed = new URL(rawUrl);
        if (parsed.username || parsed.password) return false;
        if (parsed.protocol === "https:") return true;
        return parsed.protocol === "http:" && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
    } catch {
        return false;
    }
}

export function isApprovedHeaderTemplates(headers: unknown): headers is Record<string, string> {
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) return false;
    return Object.entries(headers).every(([key, value]) => {
        if (typeof value !== "string" || !key.trim() || !value.trim()) return false;
        // Headers must reference runtime-resolved env placeholders rather than
        // embedding literal credentials in generated Supergateway configs.
        return ENV_PLACEHOLDER_PATTERN.test(value);
    });
}

export function requiredRemoteSecretNames(descriptor: Record<string, unknown>): string[] {
    const names = new Set<string>();
    if (typeof descriptor.bearer_token_env_var === "string") {
        names.add(descriptor.bearer_token_env_var);
    }
    if (descriptor.http_headers && typeof descriptor.http_headers === "object" && !Array.isArray(descriptor.http_headers)) {
        for (const template of Object.values(descriptor.http_headers)) {
            if (typeof template !== "string") continue;
            for (const match of template.matchAll(/\$\{([A-Z0-9_]+)\}/gu)) {
                if (match[1]) names.add(match[1]);
            }
        }
    }
    return [...names];
}

/**
The grants and denials one canonical permission rule contributes.
*/
interface RulesyncExternalMcpState {
    readonly allowedServers: Set<string>;
    readonly deniedServers: Set<string>;
    readonly allowedTools: Record<string, string[]>;
    readonly deniedTools: Record<string, Set<string>>;
}

/**
Deny one tool of one server. The server's allowed list gives the tool up, and
a server left with no allowed tool is removed rather than kept as an empty
list.
*/
function denyRulesyncExternalMcpTool(state: RulesyncExternalMcpState, server: string, tool: string): void {
    (state.deniedTools[server] ??= new Set<string>()).add(tool);
    const allowed = state.allowedTools[server];
    if (!allowed) return;
    const remaining = allowed.filter((candidate) => candidate !== tool);
    if (remaining.length === 0) delete state.allowedTools[server];
    else state.allowedTools[server] = remaining;
}

/**
Apply one canonical `.rulesync/permissions.jsonc` MCP rule to the grants and
denials the tunnel publishes.
*/
function applyRulesyncExternalMcpRule(key: string, rule: unknown, state: RulesyncExternalMcpState): void {
    if (!rule || typeof rule !== "object" || !key.startsWith("mcp__") || Array.isArray(rule)) return;
    const verdict = (rule as Record<string, unknown>)["*"];
    if (verdict !== "allow" && verdict !== "deny") return;
    const remainder = key.slice(5);
    const separator = remainder.indexOf("__");
    if (separator === -1) {
        if (!identifier.safeParse(remainder).success) return;
        if (verdict === "deny") {
            state.deniedServers.add(remainder);
            state.allowedServers.delete(remainder);
        } else if (!state.deniedServers.has(remainder)) {
            state.allowedServers.add(remainder);
        }
        return;
    }
    const server = remainder.slice(0, separator);
    const tool = remainder.slice(separator + 2);
    if (!identifier.safeParse(server).success || !toolIdentifier.safeParse(tool).success) return;
    if (verdict === "deny") {
        denyRulesyncExternalMcpTool(state, server, tool);
    } else if (!state.deniedServers.has(server) && !state.deniedTools[server]?.has(tool)) {
        const list = (state.allowedTools[server] ??= []);
        if (!list.includes(tool)) list.push(tool);
    }
}

/**
Derive external MCP grants and denials from canonical `.rulesync/permissions.jsonc`
so the ChatGPT tunnel does not duplicate MCP permission declarations.
*/
export function parseRulesyncExternalMcpPermissions(jsoncText: string): RulesyncExternalMcpPermissions {
    const parsed = parseJsoncObject(jsoncText, "canonical .rulesync/permissions.jsonc");
    const permission = parsed.permission;
    if (!permission || typeof permission !== "object" || Array.isArray(permission)) {
        throw new Error("Missing permission section in canonical .rulesync/permissions.jsonc");
    }
    const allowedServers = new Set<string>();
    const deniedServers = new Set<string>();
    const allowedTools: Record<string, string[]> = {};
    const deniedTools: Record<string, Set<string>> = {};

    const state: RulesyncExternalMcpState = { allowedServers, deniedServers, allowedTools, deniedTools };
    for (const [key, rule] of Object.entries(permission)) {
        applyRulesyncExternalMcpRule(key, rule, state);
    }

    return { allowedServers, deniedServers, allowedTools, deniedTools };
}

export function validateChatgptWorkspace(workspace: string, home: string, codexHome: string): string {
    if (!path.isAbsolute(workspace)) throw new Error("ChatGPT workspace must be absolute");
    const root = realpathSync(workspace);
    if (!statSync(root).isDirectory()) throw new Error("ChatGPT workspace must be a directory");
    const config = realpathSync(codexHome);
    if (isPathWithin(root, realpathSync(home)) || isPathWithin(root, config) || isPathWithin(config, root))
        throw new Error("ChatGPT workspace overlaps home or AutoDev configuration");
    return root;
}

export interface ChatgptSupergatewayEnvironmentOptions {
    /**
  Canonical AutoDev role governing this gateway's capabilities. Defaults to `orchestrator`.
  */
    readonly role?: string;
    /**
  Coordinator session identifier bound to XACPX delegation for this gateway.
  */
    readonly coordinatorSession?: string;
    /**
  Optional explicit XACPX orchestration Unix socket path.
  */
    readonly xacpxSocketPath?: string;
    /**
  Trusted host environment, used only to resolve the managed package-manager installation.
  */
    readonly environment?: NodeJS.ProcessEnv;
}

/**
The environment one role's backends run with.

The role identity is role-scoped, so the backends of one published surface
report the role they actually served and a read-only role's backends keep
their read-only confinement. The delegation coordinator stays on the shared
gateway environment: only the orchestrator surface carries the `xacpx`
server, so the gateway's own coordinator is the one that owns children.
*/
export function chatgptRoleEnvironment(role: string, workspace: string): Record<string, string> {
    const normalized = resolveChatgptRole(role);
    const workspaceName = path.basename(workspace) || "workspace";
    return {
        AUTODEV_AGENT_ROLE: normalized,
        // Each surface owns its own coordinator, so a conversation bound to one
        // role delegates under that role's identity and never another's.
        [XACPX_COORDINATOR_SESSION_ENV]: `chatgpt:${normalized}:${workspaceName}`,
        ...(roleContract(normalized).readOnly === true && {
            [MCP_FILESYSTEM_READ_ONLY_ENV]: "1"
        })
    };
}

/**
Pass this as the entire environment of the Supergateway process, not a
delta merged with the tunnel client's environment. Its children inherit
only these values. Read-only mode is set strictly from the assigned role's
canonical execution contract, never hardcoded for ChatGPT.
*/
export function chatgptSupergatewayEnvironment(
    paths: { home: string; codexHome: string; repositoryRoot: string },
    workspace: string,
    node: string,
    servicePath: string,
    options: ChatgptSupergatewayEnvironmentOptions = {}
): Record<string, string> {
    const role = resolveChatgptRole(options.role);
    const workspaceName = path.basename(workspace) || "workspace";
    const coordinatorSession = options.coordinatorSession?.trim() || `chatgpt:${role}:${workspaceName}`;
    const xacpxSocketPath = options.xacpxSocketPath?.trim() || resolveXacpxOrchestrationSocketPath(paths.codexHome, {});
    return {
        HOME: paths.home,
        CODEX_HOME: paths.codexHome,
        PATH: servicePath,
        PNPM_HOME: pnpmHome(options.environment ?? process.env, paths.home),
        AUTODEV_REPO_ROOT: paths.repositoryRoot,
        AUTODEV_NODE_BIN: node,
        AUTODEV_MCP_WORKSPACE: workspace,
        AUTODEV_AGENT_ROLE: role,
        AUTODEV_XACPX_WORKSPACE: workspace,
        AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession,
        XACPX_ORCHESTRATION_SOCKET: xacpxSocketPath
    };
}
