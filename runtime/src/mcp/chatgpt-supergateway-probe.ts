import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
  chatgptPoolServerKey,
  localPoolServerKey,
  qualifiedToolNames,
  supergatewayConfigSchema
} from "../config/render-chatgpt-supergateway.ts";
import { stopChild } from "../shared/bounded-wait.ts";
import { isEntryPoint } from "../shared/entry-point.ts";
import { compareStrings } from "../shared/sorting.ts";
import { MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import { withXacpxDiscoveryProbe } from "../xacpx/discovery-probe.ts";
import {
  CHATGPT_MCP_POOL_PORT_ENV,
  CHATGPT_MCP_POOL_TOKEN_ENV,
  chatgptBackendPoolConfigSchema,
  type ChatgptBackendPoolHandle,
  startChatgptBackendPool
} from "./chatgpt-backend-pool.ts";
import {
  GOAL_CONTINUE_BRIDGE_TOOL,
  GOAL_CONTINUE_TOOL,
  GOAL_UI_CLAIM_TOOL,
  GOAL_UI_HTML,
  GOAL_UI_MIME,
  GOAL_UI_NAME,
  GOAL_UI_STATUS_TOOL,
  GOAL_UI_TOOL,
  GOAL_UI_URI
} from "./chatgpt-goal-ui.ts";
import { CommandScheduler } from "./command-scheduler.ts";
import { createGatewayAdmission } from "./gateway-admission.ts";
import {
  closeToolDiscoverySession,
  listPaginatedMcpTools
} from "./tool-discovery.ts";
import { WORKSPACE_CONTROL_SERVER } from "./workspace-control.ts";

async function allocateLoopbackPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to allocate loopback probe port");
  }
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

type InventoryClient = Pick<
  Client,
  | "getServerCapabilities"
  | "listTools"
  | "listResources"
  | "listResourceTemplates"
  | "readResource"
>;

// Only locally constructed validation errors are safe to expose.
class ApprovedMcpInventoryError extends Error {}

/**
Validate the actual negotiated surface, not just its tool names. The sole
reviewed non-tool capability is the static goal UI on an external
workspace-control route. Local and all other surfaces remain tools-only
(with native Tasks where applicable).
*/
export async function verifyApprovedMcpInventory(
  client: InventoryClient,
  expectedTools: readonly string[],
  approvedUiTool?: string
): Promise<void> {
  const capabilities = client.getServerCapabilities();
  if (
    capabilities?.prompts ||
    capabilities?.logging ||
    capabilities?.completions
  ) {
    throw new ApprovedMcpInventoryError(
      "Unreviewed non-tool MCP capability is exposed"
    );
  }
  const resources = capabilities?.resources;
  if (approvedUiTool === undefined) {
    if (resources !== undefined)
      throw new ApprovedMcpInventoryError(
        "Unreviewed MCP resource capability is exposed"
      );
  } else if (!isDeepStrictEqual(resources, {})) {
    throw new ApprovedMcpInventoryError(
      "Expected only the approved static MCP resource capability"
    );
  }

  const approvedUiPrefix = approvedUiTool?.endsWith(GOAL_UI_TOOL)
    ? approvedUiTool.slice(0, -GOAL_UI_TOOL.length)
    : undefined;
  const approvedClaimTool = approvedUiPrefix === undefined
    ? undefined
    : approvedUiPrefix + GOAL_UI_CLAIM_TOOL;
  const approvedStatusTool = approvedUiPrefix === undefined
    ? undefined
    : approvedUiPrefix + GOAL_UI_STATUS_TOOL;
  const tools: string[] = [];
  await listPaginatedMcpTools(client, (tool) => {
    tools.push(tool.name);
    if (
      approvedUiTool !== undefined &&
      (tool.name === approvedUiTool ||
        (approvedUiPrefix !== undefined &&
          tool.name === approvedUiPrefix + GOAL_CONTINUE_TOOL)) &&
      !isDeepStrictEqual(tool._meta?.ui, { resourceUri: GOAL_UI_URI })
    ) {
      throw new ApprovedMcpInventoryError(
        "Approved goal UI tool metadata is missing or invalid"
      );
    }
    if (
      approvedUiPrefix !== undefined &&
      (tool.name === approvedClaimTool ||
        tool.name === approvedUiPrefix + GOAL_CONTINUE_BRIDGE_TOOL) &&
      !isDeepStrictEqual(tool._meta?.ui, { visibility: ["app"] })
    ) {
      throw new ApprovedMcpInventoryError(
        "Approved goal probe claim metadata is missing or invalid"
      );
    }
    if (
      approvedStatusTool !== undefined &&
      tool.name === approvedStatusTool &&
      (!isDeepStrictEqual(tool._meta?.ui, { visibility: ["model"] }) ||
        tool.annotations?.readOnlyHint !== true ||
        tool.outputSchema?.type !== "object")
    ) {
      throw new ApprovedMcpInventoryError(
        "Approved goal probe status contract is missing or invalid"
      );
    }
  });
  if (
    !isDeepStrictEqual(
      tools.sort(compareStrings),
      [...expectedTools].sort(compareStrings)
    )
  ) {
    const missing = expectedTools.filter((tool) => !tools.includes(tool));
    throw new ApprovedMcpInventoryError(
      `Discovered MCP tools do not match reviewed grants (missing: ${missing.join(", ") || "none"})`
    );
  }

  if (approvedUiTool === undefined) return;
  const [listing, templates, resource] = await Promise.all([
    client.listResources({}, { timeout: 20_000 }),
    client.listResourceTemplates({}, { timeout: 20_000 }),
    client.readResource({ uri: GOAL_UI_URI }, { timeout: 20_000 })
  ]);
  const [descriptor] = listing.resources;
  if (
    listing.nextCursor !== undefined ||
    listing.resources.length !== 1 ||
    descriptor?.uri !== GOAL_UI_URI ||
    descriptor.mimeType !== GOAL_UI_MIME ||
    descriptor.name !== GOAL_UI_NAME ||
    templates.nextCursor !== undefined ||
    templates.resourceTemplates.length > 0
  ) {
    throw new ApprovedMcpInventoryError(
      "MCP resource catalogue does not match the approved static UI"
    );
  }
  const [content] = resource.contents;
  if (
    !content ||
    resource.contents.length !== 1 ||
    content.uri !== GOAL_UI_URI ||
    content.mimeType !== GOAL_UI_MIME ||
    !("text" in content) ||
    content.text !== GOAL_UI_HTML ||
    !isDeepStrictEqual(content._meta?.ui, {
      csp: { connectDomains: [], resourceDomains: [] }
    })
  ) {
    throw new ApprovedMcpInventoryError(
      "MCP resource content does not match the approved static UI"
    );
  }
}

export async function verifyLiveMcpInventory(
  endpoint: URL,
  key: string,
  expectedTools: readonly string[],
  approvedUiTool?: string
): Promise<void> {
  const client = new Client({ name: "autodev-install-check", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${key}` } }
  });
  try {
    try {
      await client.connect(transport, { timeout: 20_000 });
    } catch {
      throw new ApprovedMcpInventoryError("Live MCP initialization failed");
    }
    try {
      await verifyApprovedMcpInventory(client, expectedTools, approvedUiTool);
    } catch (error) {
      if (error instanceof ApprovedMcpInventoryError) throw error;
      throw new ApprovedMcpInventoryError("Live MCP inventory discovery failed");
    }
  } finally {
    await closeToolDiscoverySession(client, transport);
  }
}

function requiredEnvironment(
  environment: Record<string, string>,
  name: string
): string {
  const value = environment[name];
  if (!value) throw new Error(`The gateway probe needs ${name}`);
  return value;
}

/**
A local surface refuses requests without its own key -- including the
ChatGPT ingress key -- and lists exactly its role's granted tools.
*/
async function probeLocalSurface(
  endpoint: URL,
  keyFile: string,
  ingressKey: string,
  expected: readonly string[],
  reportPhase: (phase: string) => void
): Promise<void> {
  reportPhase("local endpoint authentication");
  const key = readFileSync(keyFile, "utf8").trim();
  for (const presented of [null, ingressKey]) {
    const refused = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(presented && { authorization: `Bearer ${presented}` })
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {}
      })
    });
    if (refused.status !== 401)
      throw new Error(
        `Expected local surface ${endpoint.pathname} to refuse ${presented ? "the ingress key" : "no key"}, got ${refused.status}`
      );
  }
  const client = new Client({
    name: "autodev-install-check",
    version: "1.0.0"
  });
  try {
    reportPhase("local endpoint initialize");
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${key}` } }
      }),
      { timeout: 20_000 }
    );
    reportPhase("local endpoint tools/list and capability validation");
    await verifyApprovedMcpInventory(client, expected);
  } finally {
    await client.close().catch(() => {});
  }
}

/**
A real Streamable HTTP MCP round trip using the official SDK across independent sessions.
*/
export async function probeSupergateway(
  executable: string,
  configFile: string,
  environment: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
  ),
  reportPhase: (phase: string) => void = () => {}
): Promise<void> {
  reportPhase("read staged gateway configuration");
  const config = supergatewayConfigSchema.parse(
    JSON.parse(readFileSync(configFile, "utf8"))
  );
  const poolConfig = chatgptBackendPoolConfigSchema.parse(
    JSON.parse(
      readFileSync(
        path.join(path.dirname(configFile), "backend-pool.json"),
        "utf8"
      )
    )
  );
  const run = (xacpxCatalogueSocket?: string) =>
    probeConfiguredSupergateway(
      executable,
      configFile,
      config,
      poolConfig,
      environment,
      reportPhase,
      xacpxCatalogueSocket
    );
  if (
    Object.values(poolConfig.servers).some(
      (spec) => spec.kind !== "remote" && spec.server === MCP_SERVER_XACPX
    )
  ) {
    reportPhase("prepare XACPX discovery coordinator");
    return withXacpxDiscoveryProbe(
      environment.AUTODEV_XACPX_WORKSPACE || process.cwd(),
      environment.AUTODEV_REPO_ROOT || process.cwd(),
      environment,
      (probe) => run(probe.XACPX_ORCHESTRATION_SOCKET)
    );
  }
  return run();
}

async function probeConfiguredSupergateway(
  executable: string,
  configFile: string,
  config: ReturnType<typeof supergatewayConfigSchema.parse>,
  poolConfig: ReturnType<typeof chatgptBackendPoolConfigSchema.parse>,
  environment: Record<string, string>,
  reportPhase: (phase: string) => void,
  xacpxCatalogueSocket?: string
): Promise<void> {
  const surfaces = Object.entries(config.mcpServers).flatMap(
    ([name, surface]) =>
      "mcpServers" in surface ? [[name, surface] as const] : []
  );
  const localSurfaces = Object.values(config.mcpServers).flatMap((surface) =>
    "mcpServers" in surface ? [] : [surface]
  );
  if (surfaces.length === 0)
    throw new Error("Supergateway publishes no role surface");
  const apiKeyFile = surfaces[0]![1].apiKeyFile.replaceAll("$$", "$");
  const token = readFileSync(apiKeyFile, "utf8").split("\n", 1)[0]?.trim();
  if (!token) throw new Error("Supergateway API key file is empty");

  const probePort = await allocateLoopbackPort();
  // Every gateway member is a route on the sibling backend pool, admitting
  // local sessions exactly as the service does.
  reportPhase("start admitted backend pool");
  const pool: ChatgptBackendPoolHandle = await startChatgptBackendPool(
    poolConfig,
    {
      gatewayEnv: environment,
      commandsScheduler: new CommandScheduler(),
      ...(xacpxCatalogueSocket && { xacpxCatalogueSocket }),
      secretEnv: environment,
      ...(localSurfaces.length > 0 && {
        admission: createGatewayAdmission({
          repositoryRoot: requiredEnvironment(environment, "AUTODEV_REPO_ROOT"),
          node: requiredEnvironment(environment, "AUTODEV_NODE_BIN"),
          home: requiredEnvironment(environment, "HOME"),
          codexHome: requiredEnvironment(environment, "CODEX_HOME"),
          catalogueWorkspace: requiredEnvironment(
            environment,
            "AUTODEV_MCP_WORKSPACE"
          ),
          runtimeSource: path.resolve(import.meta.dirname, "..")
        })
      })
    }
  );
  const gatewayEnvironment = {
    ...environment,
    [CHATGPT_MCP_POOL_PORT_ENV]: String(pool.port),
    [CHATGPT_MCP_POOL_TOKEN_ENV]: pool.token
  };
  reportPhase("start Supergateway and wait for readiness");
  const child = spawn(
    executable,
    ["--config", configFile, "--port", String(probePort)],
    {
      env: gatewayEnvironment,
      stdio: ["pipe", "ignore", "inherit"]
    }
  );
  try {
    let isReady = false;
    for (let attempt = 0; attempt < 150; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          "Supergateway probe process exited before becoming ready"
        );
      }
      try {
        const response = await fetch(`http://127.0.0.1:${probePort}/readyz`, {
          signal: AbortSignal.timeout(1000)
        });
        if (response.ok) {
          isReady = true;
          break;
        }
      } catch {
        /*
        waiting for Supergateway HTTP listener
        */
      }
      await delay(200);
    }
    if (!isReady) throw new Error("Supergateway probe did not become ready");

    for (const [role, surface] of surfaces) {
      const label = /^[a-z0-9-]+$/u.test(role) ? role : "unknown";
      reportPhase(`external role ${label}: authentication`);
      const endpoint = new URL(
        `http://127.0.0.1:${probePort}${surface.path}${surface.streamableHttpPath}`
      );
      const expected = qualifiedToolNames({
        ...config,
        mcpServers: { [role]: surface }
      });
      // Derive the exception from the reviewed staged role and pool manifests,
      // never from capabilities returned by the upstream server.
      const control = surface.mcpServers[WORKSPACE_CONTROL_SERVER];
      const controlBackend =
        poolConfig.servers[
          chatgptPoolServerKey(role, WORKSPACE_CONTROL_SERVER)
        ];
      const approvedUiTool =
        control?.tools.includes(GOAL_UI_TOOL) &&
        controlBackend?.kind === "workspace-control" &&
        controlBackend.role === role &&
        controlBackend.tools.includes(GOAL_UI_TOOL)
          ? control.toolPrefix + GOAL_UI_TOOL
          : undefined;
      const unauthenticated = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {}
        })
      });
      if (unauthenticated.status !== 401) {
        throw new Error(
          `Expected unauthenticated MCP request to return 401 for role '${role}', got ${unauthenticated.status}`
        );
      }

      const requestInit: RequestInit = {
        headers: { Authorization: `Bearer ${token}` }
      };
      const primary = new Client({
        name: "autodev-install-check",
        version: "1.0.0"
      });
      const secondary = new Client({
        name: "autodev-install-check-2",
        version: "1.0.0"
      });
      const transportA = new StreamableHTTPClientTransport(endpoint, {
        requestInit
      });
      const transportB = new StreamableHTTPClientTransport(endpoint, {
        requestInit
      });
      try {
        reportPhase(`external role ${label}: initialize`);
        await primary.connect(transportA, { timeout: 20_000 });
        await secondary.connect(transportB, { timeout: 20_000 });
        if (
          !transportA.sessionId ||
          !transportB.sessionId ||
          transportA.sessionId === transportB.sessionId
        ) {
          throw new Error(
            "Supergateway failed to isolate Streamable HTTP session IDs"
          );
        }

        reportPhase(
          `external role ${label}: tools/list and capability validation`
        );
        await Promise.all([
          verifyApprovedMcpInventory(primary, expected, approvedUiTool),
          verifyApprovedMcpInventory(secondary, expected, approvedUiTool)
        ]);
      } finally {
        await Promise.allSettled([primary.close(), secondary.close()]);
      }
    }
    // Each local surface starts its own catalogue backend, so probing them
    // one after another made the install's probe as slow as the sum of every
    // backend's startup. A few workers share one queue instead.
    const queue = localSurfaces.values();
    // The reported phase names the failure, so once a surface fails the other
    // workers stop reporting and that surface's phase is the one that stands.
    let isFailed = false;
    const probeNext = async (): Promise<void> => {
      for (const surface of queue) {
        const label = /^\/local\/[a-z0-9-]+\/[a-zA-Z0-9_.-]+$/u.test(
          surface.path
        )
          ? surface.path
          : "unknown local surface";
        let current = `${label}: start`;
        try {
          await probeLocalSurface(
            new URL(
              `http://127.0.0.1:${probePort}${surface.path}${surface.streamableHttpPath}`
            ),
            surface.apiKeyFile.replaceAll("$$", "$"),
            token,
            poolConfig.servers[
              localPoolServerKey(
                ...(surface.path.split("/").slice(2) as [string, string])
              )
            ]?.tools ?? [],
            (phase) => {
              current = `${label}: ${phase}`;
              if (!isFailed) reportPhase(current);
            }
          );
        } catch (error) {
          if (!isFailed) reportPhase(current);
          isFailed = true;
          throw error;
        }
        if (isFailed) return;
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(localSurfaces.length, availableParallelism()) },
        probeNext
      )
    );
  } finally {
    await stopChild(child, { termGraceMs: 3000, killGraceMs: 3000 });
    await pool.close().catch(() => {});
  }
}

if (isEntryPoint(import.meta.url)) {
  const [, , executable, configFile] = process.argv;
  if (!executable || !configFile)
    throw new Error("Expected Supergateway executable and config");
  let phase = "startup";
  probeSupergateway(executable, configFile, undefined, (current) => {
    phase = current;
  }).catch(() => {
    // Only locally constructed phase labels; never print upstream errors,
    // protocol payloads, arguments, credential values or file contents.
    process.stderr.write(`Supergateway MCP preflight failed (${phase})\n`);
    process.exitCode = 1;
  });
}
