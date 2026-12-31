/**
Read-only acceptance checks for the installed combined gateway. Tool
inventory and native Tasks are independent capabilities: an advertised Tasks
object does not prove that the aggregator can route even tasks/list.
*/
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, ListTasksResultSchema, McpError, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { CHATGPT_SURFACE_NAME, qualifiedToolNames } from "../config/render-chatgpt-supergateway.ts";
import { inspectLiveMcpInventory } from "../mcp/chatgpt-supergateway-probe.ts";
import { resolveGatewayClient } from "../mcp/gateway-client.ts";
import { EXTERNAL_ADMISSION_REFUSAL_CODE, EXTERNAL_CONVERSATION_IDENTITY_REQUIRED, SESSION_GRANT_META_KEY } from "../mcp/session-grant.ts";
import { closeToolDiscoverySession, listPaginatedMcpTools } from "../mcp/tool-discovery.ts";
import { WORKSPACE_CONTROL_SERVER } from "../mcp/workspace-control.ts";
import { hasCanonicalRoutingConstraint } from "../mcp/xacpx-routing-tool-contract.ts";
import { delegatedRoleEligibilitySchema, isRecord } from "../shared/core-contract.ts";
import { roleContract } from "../shared/execution-contract.ts";
import { writeLine } from "../shared/output.ts";
import { privateRead } from "../shared/private-service-files.ts";
import { compareStrings } from "../shared/sorting.ts";
import { MCP_SERVER_COMMANDS, MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import { isIpcEndpointListening } from "../shared/unix-socket-ownership.ts";
import { probeEmptyXacpxPeerList } from "../shared/xacpx-peer-listing.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { missingRequiredXacpxTools } from "./mcp-gateway-policy-review.ts";
import { mcpGatewayAuthPaths, readInstalledMcpGatewayConfig, readInstalledMcpGatewayPool, readMcpGatewayState } from "./mcp-gateway-service.ts";

const INITIALIZE_FAILED_STATUS = "initialize-failed";
const LISTING_FAILED_STATUS = "listing-failed";
const ADMISSION_FAILED_STATUS = "admission-failed";

const taskListingStatusSchema = z.enum([
    "ok",
    "unbound-refusal",
    "not-advertised",
    "method-not-found",
    LISTING_FAILED_STATUS,
    "listing-incomplete",
    "unexpected-tasks",
    INITIALIZE_FAILED_STATUS,
    ADMISSION_FAILED_STATUS
]);

export const nativeTaskListingReportSchema = z
    .strictObject({
        status: taskListingStatusSchema,
        protocolVersion: z.string().optional()
    })
    .readonly();
export type NativeTaskListingReport = z.infer<typeof nativeTaskListingReportSchema>;

export const gatewayTaskListingReportSchema = z
    .strictObject({
        role: z.string(),
        surface: z.enum(["combined", "local-commands"]),
        status: taskListingStatusSchema,
        protocolVersion: z.string().optional()
    })
    .readonly();
export type GatewayTaskListingReport = z.infer<typeof gatewayTaskListingReportSchema>;

/**
Never create or mutate tasks, supply a forged conversation identity, or
return task data. A fresh external session must not see any other owner's
tasks. An exact unbound refusal never proves a working admitted listing.
Distinguish a missing method from a generic transport failure.
*/
export async function probeNativeTaskListing(
    endpoint: URL,
    key: string,
    options: {
        readonly grant?: () => string;
        readonly expectUnboundRefusal?: boolean;
    } = {}
): Promise<NativeTaskListingReport> {
    const client = new Client({
        name: "autodev-task-listing-check",
        version: "1.0.0"
    });
    const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${key}` } }
    });
    const timeout = { timeout: 10_000 };
    try {
        try {
            await client.connect(transport, timeout);
        } catch {
            return { status: INITIALIZE_FAILED_STATUS };
        }
        const version = transport.protocolVersion;
        const protocol = version ? { protocolVersion: version } : {};
        if (!client.getServerCapabilities()?.tasks?.list) return { ...protocol, status: "not-advertised" };
        try {
            const result = await client.request(
                {
                    method: "tasks/list",
                    params: options.grant ? { _meta: { [SESSION_GRANT_META_KEY]: options.grant() } } : {}
                },
                ListTasksResultSchema,
                timeout
            );
            if (options?.expectUnboundRefusal) {
                return { ...protocol, status: "unexpected-tasks" };
            }
            return {
                ...protocol,
                status: result.tasks.length > 0 ? "unexpected-tasks" : result.nextCursor ? "listing-incomplete" : "ok"
            };
        } catch (error) {
            if (error instanceof McpError && error.code === ErrorCode.MethodNotFound) return { ...protocol, status: "method-not-found" };
            if (
                options.expectUnboundRefusal &&
                error instanceof McpError &&
                error.code === EXTERNAL_ADMISSION_REFUSAL_CODE &&
                error.message === new McpError(EXTERNAL_ADMISSION_REFUSAL_CODE, EXTERNAL_CONVERSATION_IDENTITY_REQUIRED).message
            ) {
                return { ...protocol, status: "unbound-refusal" };
            }
            return {
                ...protocol,
                status: LISTING_FAILED_STATUS
            };
        }
    } finally {
        await closeToolDiscoverySession(client, transport);
    }
}

/**
Exact admitted listings and the hosted unbound refusal are independent
observations. An unexpected result on either surface cannot become success.
*/
export function summarizeGatewayTaskListing(reports: readonly GatewayTaskListingReport[]) {
    let observedBound = 0;
    let observedUnbound = 0;
    let notAdvertised = 0;
    const failures: GatewayTaskListingReport[] = [];
    for (const report of reports) {
        if (report.surface === "local-commands" && report.status === "ok") observedBound += 1;
        else if (report.surface === "combined" && report.status === "unbound-refusal") observedUnbound += 1;
        else if (report.status === "not-advertised") notAdvertised += 1;
        else failures.push(report);
    }
    return { observedBound, observedUnbound, notAdvertised, failures };
}

// Use only the installed, validated generation and private ingress key.
function readInstalledGateway(codexHome: string) {
    const state = readMcpGatewayState(codexHome);
    if (!state) throw new Error("The AutoDev MCP gateway is not configured.");
    const { keyFile } = mcpGatewayAuthPaths(codexHome);
    const key = privateRead(keyFile);
    if (!key) throw new Error("The gateway's private ingress key is unavailable.");
    const config = readInstalledMcpGatewayConfig(codexHome, state);
    return { state, key, config };
}

/**
Check combined external and normally admitted local Commands independently.
A combined aggregator can strip Tasks even while a single-server local
route preserves them. Never infer one result from the other.
*/
export function checkGatewayTaskListing(codexHome: string, home = process.env.HOME?.trim() || homedir()): Promise<GatewayTaskListingReport[]> {
    const { state, key, config } = readInstalledGateway(codexHome);
    const probes: Promise<GatewayTaskListingReport>[] = [];
    for (const [name, surface] of Object.entries(config.mcpServers)) {
        if ("mcpServers" in surface) {
            if ([MCP_SERVER_COMMANDS, MCP_SERVER_XACPX].every((server) => !Object.hasOwn(surface.mcpServers, server))) continue;
            const endpoint = new URL(`http://127.0.0.1:${config.port}${surface.path}${surface.streamableHttpPath}`);
            probes.push(
                (async (): Promise<GatewayTaskListingReport> => {
                    const report = await probeNativeTaskListing(endpoint, key, {
                        expectUnboundRefusal: true
                    });
                    return {
                        role: name,
                        surface: "combined",
                        ...report
                    };
                })()
            );
            continue;
        }
        const role = LOCAL_COMMANDS_PATH_PATTERN.exec(surface.path)?.[1];
        if (!role) continue;
        probes.push(
            (async (): Promise<GatewayTaskListingReport> => {
                const base = { role, surface: "local-commands" as const };
                let connection: ReturnType<typeof resolveGatewayClient>;
                try {
                    connection = resolveGatewayClient({
                        server: MCP_SERVER_COMMANDS,
                        cwd: state.workspace,
                        env: {
                            HOME: home,
                            CODEX_HOME: codexHome,
                            AUTODEV_AGENT_ROLE: role
                        }
                    });
                } catch {
                    return { ...base, status: ADMISSION_FAILED_STATUS };
                }
                return {
                    ...base,
                    ...(await probeNativeTaskListing(connection.url, connection.key, {
                        grant: connection.grant
                    }))
                };
            })()
        );
    }
    return Promise.all(probes);
}

/**
The local Commands route a role is served on.
*/
const LOCAL_COMMANDS_PATH_PATTERN = /^\/local\/([a-z0-9-]+)\/commands$/u;

const gatewayToolListingStatusSchema = z.enum([
    "ok",
    "surface-missing",
    INITIALIZE_FAILED_STATUS,
    LISTING_FAILED_STATUS,
    "inventory-mismatch",
    "contract-mismatch",
    "delegation-unavailable",
    "contract-incomplete"
]);

export const gatewayToolListingReportSchema = z
    .strictObject({
        role: z.string(),
        status: gatewayToolListingStatusSchema,
        expectedTools: z.array(z.string()).readonly(),
        actualTools: z.array(z.string()).readonly(),
        missingTools: z.array(z.string()).readonly(),
        unexpectedTools: z.array(z.string()).readonly(),
        unpublishedContractServers: z.array(z.string()).readonly(),
        missingDelegationTools: z.array(z.string()).readonly(),
        reason: z.string().optional()
    })
    .readonly();
export type GatewayToolListingReport = z.infer<typeof gatewayToolListingReportSchema>;

function qualifiedPrefix(server: string): string {
    return server.replaceAll("-", "_") + "__";
}

/**
Compare the live listing with installed grants and the canonical role.
*/
export function compareGatewayToolInventory(
    role: string,
    contractServers: readonly string[],
    expectedTools: readonly string[],
    actualTools: readonly string[],
    failure?: "surface-missing" | typeof INITIALIZE_FAILED_STATUS | typeof LISTING_FAILED_STATUS
): GatewayToolListingReport {
    const expected = new Set(expectedTools);
    const actual = new Set(actualTools);
    const missingTools = [...expected].filter((tool) => !actual.has(tool)).sort(compareStrings);
    const unexpectedTools = [...actual].filter((tool) => !expected.has(tool)).sort(compareStrings);
    const unpublishedContractServers = contractServers.filter((server) => actualTools.every((tool) => !tool.startsWith(qualifiedPrefix(server))));
    const prefix = qualifiedPrefix(MCP_SERVER_XACPX);
    const missingDelegationTools = contractServers.includes(MCP_SERVER_XACPX)
        ? missingRequiredXacpxTools(actualTools.filter((tool) => tool.startsWith(prefix)).map((tool) => tool.slice(prefix.length)))
        : [];
    const status =
        failure ??
        (missingTools.length > 0 || unexpectedTools.length > 0
            ? "inventory-mismatch"
            : missingDelegationTools.length > 0
              ? "delegation-unavailable"
              : unpublishedContractServers.length > 0
                ? "contract-incomplete"
                : "ok");
    return {
        role,
        status,
        expectedTools: [...expected].sort(compareStrings),
        actualTools: [...actual].sort(compareStrings),
        missingTools,
        unexpectedTools,
        unpublishedContractServers,
        missingDelegationTools
    };
}

/**
Discover the one ChatGPT surface's live tools and check each served role's
share of it, without executing any tools or inventing a trusted ChatGPT
conversation identity. The surface lists the union of the roles' tools; a role
is missing a tool its grants name, and a tool no role grants is unexpected.
This separates installed gateway discovery from tunnel/client-side inventory
and task execution.
*/
export async function checkGatewayTools(codexHome: string): Promise<GatewayToolListingReport[]> {
    const { state, key, config } = readInstalledGateway(codexHome);
    const pool = readInstalledMcpGatewayPool(codexHome, state);
    const surface = config.mcpServers[CHATGPT_SURFACE_NAME];
    if (!surface || !("mcpServers" in surface) || !pool.surface) {
        return state.roles.map((role) => compareGatewayToolInventory(role, roleContract(role).mcp, [], [], "surface-missing"));
    }
    const shared = surface;
    const union = qualifiedToolNames({
        ...config,
        mcpServers: { [CHATGPT_SURFACE_NAME]: shared }
    });
    const endpoint = new URL(`http://127.0.0.1:${config.port}${shared.path}${shared.streamableHttpPath}`);
    const control = shared.mcpServers[WORKSPACE_CONTROL_SERVER];
    const inventory = await inspectLiveMcpInventory(endpoint, key, union, control?.toolPrefix);
    const unlisted = new Set(union);
    const strangers = inventory.tools.filter((tool) => !unlisted.has(tool));
    return state.roles.map((role) => {
        const expected = Object.entries(pool.surface!.servers).flatMap(([server, byRole]) => {
            const route = byRole[role];
            const prefix = shared.mcpServers[server]?.toolPrefix;
            return route && prefix ? (pool.servers[route]?.tools ?? []).map((tool) => prefix + tool) : [];
        });
        const owned = new Set(expected);
        const comparison = compareGatewayToolInventory(
            role,
            roleContract(role).mcp,
            expected,
            [...inventory.tools.filter((tool) => owned.has(tool)), ...strangers],
            inventory.status === INITIALIZE_FAILED_STATUS || inventory.status === LISTING_FAILED_STATUS ? inventory.status : undefined
        );
        if (inventory.status === "ok") return comparison;
        return {
            ...comparison,
            status: comparison.status === "ok" ? "contract-mismatch" : comparison.status,
            reason: inventory.reason
        };
    });
}

export const gatewayXacpxReportSchema = z
    .strictObject({
        role: z.string(),
        status: z.enum([
            "ok",
            ADMISSION_FAILED_STATUS,
            INITIALIZE_FAILED_STATUS,
            "router-ipc-unavailable",
            "scoped-call-failed",
            "unexpected-task-list",
            "incomplete-tool-surface",
            "routing-constraint-contract-mismatch",
            "eligibility-capability-unavailable",
            "invalid-eligibility-verdict",
            "peer-capability-unavailable",
            "unexpected-peer-list",
            "message-capability-unavailable",
            "unexpected-message-record"
        ])
    })
    .readonly();
export type GatewayXacpxReport = z.infer<typeof gatewayXacpxReportSchema>;

/**
Qualify the real XACPX backend through a fresh, normally admitted local
operator session, rather than the discovery-only coordinator. Both the
read-only task listing and peer delegation listing must succeed and be empty,
and the admitted backend must expose the complete required XACPX task and peer
tool surface. Never forge a ChatGPT conversation, launch children, return task
data or surface arbitrary upstream errors.
*/
export async function checkGatewayXacpx(codexHome: string, home: string): Promise<GatewayXacpxReport[]> {
    const { state } = readInstalledGateway(codexHome);
    const role = "orchestrator";
    let connection: ReturnType<typeof resolveGatewayClient>;
    try {
        connection = resolveGatewayClient({
            server: MCP_SERVER_XACPX,
            cwd: state.workspace,
            env: { HOME: home, CODEX_HOME: codexHome, AUTODEV_AGENT_ROLE: role }
        });
    } catch {
        return [{ role, status: ADMISSION_FAILED_STATUS }];
    }
    const client = new Client({
        name: "autodev-xacpx-scoped-check",
        version: "1.0.0"
    });
    const transport = new StreamableHTTPClientTransport(connection.url, {
        requestInit: { headers: { Authorization: `Bearer ${connection.key}` } }
    });
    const callFailure = async (): Promise<GatewayXacpxReport[]> => {
        // The managed gateway derives its public Router socket from CODEX_HOME,
        // without inheriting a caller's environment. Check that exact listener
        // only to distinguish a missing Router endpoint from a scoped-call
        // failure. A successful connection alone cannot prove MCP readiness.
        const socket = resolveXacpxOrchestrationSocketPath(codexHome, {});
        const listening = await isIpcEndpointListening(socket, 1000);
        return [
            {
                role,
                status: listening ? "scoped-call-failed" : "router-ipc-unavailable"
            }
        ];
    };
    try {
        try {
            await client.connect(transport, { timeout: 20_000 });
        } catch {
            return [{ role, status: INITIALIZE_FAILED_STATUS }];
        }
        try {
            const result = await client.callTool(
                {
                    name: "task_list",
                    arguments: {},
                    _meta: { [SESSION_GRANT_META_KEY]: connection.grant() }
                },
                undefined,
                { timeout: 40_000 }
            );
            if (result.isError) return await callFailure();
            const content = result.structuredContent;
            if (!isRecord(content) || !Array.isArray(content.tasks) || content.tasks.length > 0) {
                return [{ role, status: "unexpected-task-list" }];
            }
        } catch {
            return await callFailure();
        }
        try {
            const discoveredTools = new Map<string, Tool>();
            await listPaginatedMcpTools(client, (tool) => {
                discoveredTools.set(tool.name, tool);
            });
            if (missingRequiredXacpxTools(discoveredTools.keys().toArray()).length > 0) {
                return [{ role, status: "incomplete-tool-surface" }];
            }
            if (
                !hasCanonicalRoutingConstraint(discoveredTools.get("delegate_request")!, false) ||
                !hasCanonicalRoutingConstraint(discoveredTools.get("delegate_batch")!, true)
            ) {
                return [{ role, status: "routing-constraint-contract-mismatch" }];
            }
        } catch {
            return [{ role, status: "incomplete-tool-surface" }];
        }
        try {
            // Eligibility is an advisory read. A valid verdict with no
            // available capacity (including exhausted quotas) is healthy.
            const eligibility = await client.callTool(
                { name: "provider_eligibility", arguments: { role: "explorer" }, _meta: { [SESSION_GRANT_META_KEY]: connection.grant() } },
                undefined,
                { timeout: 40_000 }
            );
            if (eligibility.isError) return [{ role, status: "eligibility-capability-unavailable" }];
            const verdict = delegatedRoleEligibilitySchema.safeParse(eligibility.structuredContent);
            if (!verdict.success || verdict.data.role !== "explorer") return [{ role, status: "invalid-eligibility-verdict" }];
        } catch {
            return [{ role, status: "eligibility-capability-unavailable" }];
        }
        const peerStatus = await probeEmptyXacpxPeerList(client, 40_000, () => ({
            [SESSION_GRANT_META_KEY]: connection.grant()
        }));
        if (peerStatus !== "ok") {
            return [
                {
                    role,
                    status:
                        peerStatus === "invalid-result" || peerStatus === "unexpected-requests"
                            ? "unexpected-peer-list"
                            : "peer-capability-unavailable"
                }
            ];
        }
        try {
            const result = await client.callTool(
                {
                    name: "agent_message_get",
                    arguments: { messageId: randomUUID() },
                    _meta: { [SESSION_GRANT_META_KEY]: connection.grant() }
                },
                undefined,
                { timeout: 10_000 }
            );
            if (result.isError) return [{ role, status: "message-capability-unavailable" }];
            const content = result.structuredContent;
            return [{ role, status: isRecord(content) && content.message === null ? "ok" : "unexpected-message-record" }];
        } catch {
            return [{ role, status: "message-capability-unavailable" }];
        }
    } finally {
        await closeToolDiscoverySession(client, transport);
    }
}

/**
Normal install must qualify actual admission, not only catalogue discovery.
*/
export async function requireGatewayXacpxReady(codexHome: string, home: string, check: typeof checkGatewayXacpx = checkGatewayXacpx): Promise<void> {
    const reports = await check(codexHome, home);
    if (reports.length === 0 || reports.some((report) => report.status !== "ok")) {
        const failures = reports.map((report) => `${report.role}: ${report.status}`).join(", ");
        const maintenance = reports.some((report) => report.status === "router-ipc-unavailable")
            ? " Normal installation checks the ingress contract and performs required maintenance automatically. If IPC remains unavailable, inspect the managed Router startup logs rather than repeating restarts."
            : "";
        throw new Error(
            `Live XACPX admission failed (${failures || "no role reports"}). Run pnpm autodev -- router status and pnpm autodev -- gateway check-xacpx. Discovery alone does not qualify delegation.${maintenance}`
        );
    }
    writeLine("AutoDev live XACPX coordinator admission, task listing, peer listing and message lookup verified.");
}
