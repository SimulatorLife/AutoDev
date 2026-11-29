/**
Read-only acceptance checks for the installed combined gateway. Tool
inventory and native Tasks are independent capabilities: an advertised Tasks
object does not prove that the aggregator can route even tasks/list.
*/
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import {
  qualifiedToolNames,
  supergatewayConfigSchema
} from "../config/render-chatgpt-supergateway.ts";
import { listPaginatedMcpTools } from "../mcp/tool-discovery.ts";
import { roleContract } from "../shared/execution-contract.ts";
import { privateRead } from "../shared/private-service-files.ts";
import { MCP_SERVER_COMMANDS, MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import {
  generationPath,
  mcpGatewayAuthPaths,
  readMcpGatewayState
} from "./mcp-gateway-service.ts";
import { missingRequiredXacpxTools } from "./mcp-gateway-policy-review.ts";

type TaskListingStatus =
  | "ok"
  | "not-advertised"
  | "method-not-found"
  | "listing-failed"
  | "listing-incomplete"
  | "unexpected-tasks"
  | "initialize-failed";

export interface NativeTaskListingReport {
  readonly status: TaskListingStatus;
  readonly protocolVersion?: string;
}

export interface GatewayTaskListingReport extends NativeTaskListingReport {
  readonly role: string;
}

/**
Never create or mutate tasks, supply a forged conversation identity, or
return task data. A fresh external session must not see any other owner's
tasks. Distinguish a missing method from a generic transport failure.
*/
export async function probeNativeTaskListing(
  endpoint: URL,
  key: string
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
      return { status: "initialize-failed" };
    }
    const version = transport.protocolVersion;
    const protocol = version ? { protocolVersion: version } : {};
    if (!client.getServerCapabilities()?.tasks?.list)
      return { ...protocol, status: "not-advertised" };
    try {
      const result = await client.experimental.tasks.listTasks(
        undefined,
        timeout
      );
      return {
        ...protocol,
        status:
          result.tasks.length > 0
            ? "unexpected-tasks"
            : result.nextCursor
              ? "listing-incomplete"
              : "ok"
      };
    } catch (error) {
      return {
        ...protocol,
        status:
          error instanceof McpError && error.code === ErrorCode.MethodNotFound
            ? "method-not-found"
            : "listing-failed"
      };
    }
  } finally {
    await closeProbe(client, transport);
  }
}

// Bound DELETE just as the local gateway adapter does. A failed termination
// must not prevent transport cleanup or mask the report.
async function closeProbe(
  client: Client,
  transport: StreamableHTTPClientTransport
): Promise<void> {
  const deadline = setTimeout(() => {
    void transport.close().catch(() => {});
  }, 1000);
  deadline.unref();
  try {
    await transport.terminateSession().catch(() => {});
  } finally {
    clearTimeout(deadline);
    await Promise.allSettled([client.close(), transport.close()]);
  }
}

// Use only the installed, validated generation and private ingress key.
function readInstalledGateway(codexHome: string) {
  const state = readMcpGatewayState(codexHome);
  if (!state) throw new Error("The AutoDev MCP gateway is not configured.");
  const { keyFile } = mcpGatewayAuthPaths(codexHome);
  const key = privateRead(keyFile);
  if (!key) throw new Error("The gateway's private ingress key is unavailable.");
  const generation = generationPath(path.dirname(keyFile), state.generation);
  // Do not propagate parse errors containing installed configuration text.
  const config = (() => {
    try {
      return supergatewayConfigSchema.parse(
        JSON.parse(privateRead(path.join(generation, "supergateway.json")))
      );
    } catch {
      throw new Error("The installed gateway configuration is unavailable or invalid.");
    }
  })();
  if (config.port !== state.mcpPort)
    throw new Error(
      "The gateway configuration does not match its installed state."
    );
  return { state, key, config };
}

/** Only query combined role surfaces that publish a task-capable backend. */
export async function checkGatewayTaskListing(
  codexHome: string
): Promise<GatewayTaskListingReport[]> {
  const { key, config } = readInstalledGateway(codexHome);
  const surfaces = Object.entries(config.mcpServers).filter(
    ([, surface]) =>
      "mcpServers" in surface &&
      [MCP_SERVER_COMMANDS, MCP_SERVER_XACPX].some((server) =>
        Object.hasOwn(surface.mcpServers, server)
      )
  );
  return Promise.all(
    surfaces.map(async ([role, surface]) => {
      const endpoint = new URL(
        `http://127.0.0.1:${config.port}${surface.path}${surface.streamableHttpPath}`
      );
      return { role, ...(await probeNativeTaskListing(endpoint, key)) };
    })
  );
}

export interface GatewayToolListingReport {
  readonly role: string;
  readonly status:
    | "ok"
    | "surface-missing"
    | "initialize-failed"
    | "listing-failed"
    | "inventory-mismatch"
    | "delegation-unavailable"
    | "contract-incomplete";
  readonly expectedTools: readonly string[];
  readonly actualTools: readonly string[];
  readonly missingTools: readonly string[];
  readonly unexpectedTools: readonly string[];
  readonly unpublishedContractServers: readonly string[];
  readonly missingDelegationTools: readonly string[];
}

function qualifiedPrefix(server: string): string {
  return server.replaceAll("-", "_") + "__";
}

/** Compare the live listing with installed grants and the canonical role. */
export function compareGatewayToolInventory(
  role: string,
  contractServers: readonly string[],
  expectedTools: readonly string[],
  actualTools: readonly string[],
  failure?: "surface-missing" | "initialize-failed" | "listing-failed"
): GatewayToolListingReport {
  const expected = new Set(expectedTools);
  const actual = new Set(actualTools);
  const missingTools = [...expected].filter((tool) => !actual.has(tool)).sort();
  const unexpectedTools = [...actual].filter((tool) => !expected.has(tool)).sort();
  const unpublishedContractServers = contractServers.filter(
    (server) => !actualTools.some((tool) => tool.startsWith(qualifiedPrefix(server)))
  );
  const prefix = qualifiedPrefix(MCP_SERVER_XACPX);
  const missingDelegationTools = contractServers.includes(MCP_SERVER_XACPX)
    ? missingRequiredXacpxTools(
        actualTools.filter((tool) => tool.startsWith(prefix))
          .map((tool) => tool.slice(prefix.length))
      )
    : [];
  const status = failure ??
    (missingTools.length || unexpectedTools.length
      ? "inventory-mismatch"
      : missingDelegationTools.length
        ? "delegation-unavailable"
        : unpublishedContractServers.length
          ? "contract-incomplete"
          : "ok");
  return {
    role,
    status,
    expectedTools: [...expected].sort(),
    actualTools: [...actual].sort(),
    missingTools,
    unexpectedTools,
    unpublishedContractServers,
    missingDelegationTools
  };
}

/**
Discover the actual combined role surfaces, without executing any tools or
inventing a trusted ChatGPT conversation identity. This separates installed
gateway discovery from tunnel/client-side inventory and task execution.
*/
export async function checkGatewayTools(
  codexHome: string
): Promise<GatewayToolListingReport[]> {
  const { state, key, config } = readInstalledGateway(codexHome);
  return Promise.all(state.roles.map(async (role) => {
    const servers = roleContract(role).mcp;
    const surface = config.mcpServers[role];
    if (!surface || !("mcpServers" in surface))
      return compareGatewayToolInventory(role, servers, [], [], "surface-missing");
    const expected = qualifiedToolNames({
      ...config, mcpServers: { [role]: surface }
    });
    const endpoint = new URL(
      `http://127.0.0.1:${config.port}${surface.path}${surface.streamableHttpPath}`
    );
    const client = new Client({
      name: "autodev-tool-listing-check",
      version: "1.0.0"
    });
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${key}` } }
    });
    const timeout = { timeout: 20_000 };
    try {
      try {
        await client.connect(transport, timeout);
      } catch {
        return compareGatewayToolInventory(role, servers, expected, [], "initialize-failed");
      }
      const actual: string[] = [];
      try {
        await listPaginatedMcpTools(client, (tool) => actual.push(tool.name));
      } catch {
        return compareGatewayToolInventory(role, servers, expected, actual, "listing-failed");
      }
      return compareGatewayToolInventory(role, servers, expected, actual);
    } finally {
      await closeProbe(client, transport);
    }
  }));
}
