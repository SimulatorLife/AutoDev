import { realpathSync } from "node:fs";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { errorMessage } from "../shared/error-message.ts";
import { providerRoutingUpdateSchema } from "../shared/provider-routing-contract.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { requestXacpxOrchestration } from "../xacpx/orchestration-client.ts";

const ROLE_ENV = "AUTODEV_AGENT_ROLE";
const WORKSPACE_ENV = "AUTODEV_MCP_WORKSPACE";
const INTERNAL_REPOSITORY_ENV = "AUTODEV_INTERNAL_REPO_ROOT";
const COORDINATOR_ENV = "AUTODEV_XACPX_COORDINATOR_SESSION";

export interface AutoDevelopmentMcpScope {
    readonly workspace: string;
    readonly coordinatorSession: string;
}

/**
The gateway supplies the role, active workspace and AutoDev checkout root.
This MCP has no authority when it is run outside that exact repository scope.
*/
export function resolveAutoDevelopmentMcpScope(environment: NodeJS.ProcessEnv = process.env): AutoDevelopmentMcpScope {
    const role = environment[ROLE_ENV]?.trim().toLowerCase();
    if (role !== "orchestrator") throw new Error("The AutoDev MCP is available only to the orchestrator role.");
    const workspace = environment[WORKSPACE_ENV]?.trim();
    const repositoryRoot = environment[INTERNAL_REPOSITORY_ENV]?.trim();
    const coordinatorSession = environment[COORDINATOR_ENV]?.trim();
    if (!workspace || !repositoryRoot || !coordinatorSession) {
        throw new Error("The AutoDev MCP requires a gateway-admitted AutoDev repository coordinator scope.");
    }
    try {
        if (realpathSync(workspace) !== realpathSync(repositoryRoot)) {
            throw new Error("The AutoDev MCP is available only while the AutoDev repository is the active workspace.");
        }
    } catch (error) {
        if (error instanceof Error && error.message.startsWith("The AutoDev MCP")) throw error;
        throw new Error("The AutoDev MCP could not verify the active repository scope.", { cause: error });
    }
    return { workspace, coordinatorSession };
}

function jsonResult(value: unknown, isError = false) {
    return {
        content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
        ...(isError && { isError: true })
    };
}

export interface AutoDevelopmentMcpOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly request?: typeof requestXacpxOrchestration;
}

export function createAutoDevelopmentMcpServer({
    environment = process.env,
    request = requestXacpxOrchestration
}: AutoDevelopmentMcpOptions = {}): McpServer {
    const server = new McpServer({ name: "autodev", version: "1.0.0" });
    let registration: Promise<void> | undefined;
    const socketPath = resolveXacpxOrchestrationSocketPath(undefined, environment);

    const registerCoordinator = async (scope: AutoDevelopmentMcpScope): Promise<void> => {
        await request(socketPath, "coordinator.register_external", {
            coordinatorSession: scope.coordinatorSession,
            workspace: scope.workspace
        });
    };

    const ensureCoordinator = async (scope: AutoDevelopmentMcpScope): Promise<void> => {
        registration ??= registerCoordinator(scope);
        const pending = registration;
        try {
            await pending;
        } catch (error) {
            if (registration === pending) registration = undefined;
            throw error;
        }
    };

    const callRouter = async (scope: AutoDevelopmentMcpScope, method: string, parameters: Record<string, unknown>): Promise<unknown> => {
        await ensureCoordinator(scope);
        return request(socketPath, method, parameters);
    };

    server.registerTool(
        "list_model_providers",
        {
            title: "List AutoDev model providers",
            description:
                "Read current AutoDev Router provider enablement, priorities, assigned and effective models and reasoning effort, discovered models, eligibility, capacity limits, and model-API host readiness for one role.",
            inputSchema: z.object({ role: z.string().trim().min(1).optional() }).strict(),
            annotations: { readOnlyHint: true, openWorldHint: false }
        },
        async ({ role }) => {
            try {
                const scope = resolveAutoDevelopmentMcpScope(environment);
                const result = await callRouter(scope, "provider.list", {
                    coordinatorSession: scope.coordinatorSession,
                    role: role ?? "default"
                });
                return jsonResult(result);
            } catch (error) {
                return jsonResult({ error: errorMessage(error) }, true);
            }
        }
    );

    server.registerTool(
        "update_provider_routing",
        {
            title: "Update AutoDev provider routing",
            description:
                "Change canonical Router settings for one provider: global enablement, orchestrator or subagent priority, assigned model and reasoning effort, or a named subagent model. To direct a child task, update the routing policy first, then create and manage it with the XACPX tools.",
            inputSchema: providerRoutingUpdateSchema,
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
        },
        async ({ provider, enabled, scope: settingScope, agentRole, priority, model, reasoningEffort }) => {
            try {
                const scope = resolveAutoDevelopmentMcpScope(environment);
                const result = await callRouter(scope, "provider.update", {
                    coordinatorSession: scope.coordinatorSession,
                    provider: provider.trim(),
                    ...(enabled !== undefined && { enabled }),
                    ...(settingScope && { scope: settingScope }),
                    ...(agentRole && { agentRole: agentRole.trim() }),
                    ...(priority !== undefined && { priority }),
                    ...(model !== undefined && { model: model === null ? null : model.trim() }),
                    ...(reasoningEffort !== undefined && {
                        reasoningEffort: reasoningEffort === null ? null : reasoningEffort.trim()
                    })
                });
                return jsonResult(result);
            } catch (error) {
                return jsonResult({ error: errorMessage(error) }, true);
            }
        }
    );

    return server;
}
