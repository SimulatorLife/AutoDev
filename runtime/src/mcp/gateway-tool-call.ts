/**
One read-only tool call through the installed gateway, on behalf of the
Runtime itself.

The call takes the path an agent's call takes: the role's own published
surface, a signed grant for one admitted workspace, and the live backend
behind it. So an answer is evidence that the tool runs, which a tool listing
or a role grant is not.
*/
import { homedir } from "node:os";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallToolResult, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { compareStrings } from "@simulatorlife/autodev-core";

import { getDefaultExecutionContract } from "../shared/execution-contract.ts";
import { readLocalAdmission } from "../shared/local-admission.ts";
import { isGrantedByContract } from "../shared/role-access.ts";
import { issueLaunchGrant, localSurfaceUrl } from "./gateway-admission.ts";
import { SESSION_GRANT_META_KEY } from "./session-grant.ts";
import { closeToolDiscoverySession } from "./tool-discovery.ts";

export interface GatewayToolCallOptions {
    readonly clientName: string;
    readonly codexHome: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly role: string;
    readonly server: string;
    readonly tool: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    /**
  The checkout the call's grant is bound to.
    */
    readonly checkout: string;
    /**
  How long connecting and calling may take together.
    */
    readonly timeoutMs: number;
    readonly signal?: AbortSignal | undefined;
}

export type GatewayToolCallRefusal =
    "gateway_not_installed" | "workspace_not_admitted" | "surface_unavailable" | "gateway_refused" | "gateway_unreachable";

export type GatewayToolCallOutcome =
    | { readonly [Refusal in GatewayToolCallRefusal]: { readonly status: Refusal } }[GatewayToolCallRefusal]
    | { readonly status: "answered"; readonly result: CallToolResult; readonly workspace: string; readonly durationMs: number };

/**
The delegated roles whose contract grants one tool, in the order a Runtime
call should prefer them: read-only roles first, then by name. A workspace's
own role list narrows them; nothing here widens a grant.
*/
export function rolesGrantedTool(server: string, tool: string, workspaceRoles: readonly string[] | null) {
    return Object.entries(getDefaultExecutionContract().roles ?? {})
        .filter(([name, contract]) => {
            if (name === "orchestrator" || !isGrantedByContract(contract, server, tool)) return false;
            return workspaceRoles === null || workspaceRoles.includes(name);
        })
        .map(([name, contract]) => ({ name, isReadOnly: contract.readOnly === true }))
        .sort((left, right) => Number(right.isReadOnly) - Number(left.isReadOnly) || compareStrings(left.name, right.name));
}

function refusalOf(error: unknown): GatewayToolCallRefusal {
    if (!(error instanceof StreamableHTTPError)) return "gateway_unreachable";
    if (error.code === 404) return "surface_unavailable";
    return error.code === 401 || error.code === 403 ? "gateway_refused" : "gateway_unreachable";
}

export async function callGatewayTool(options: GatewayToolCallOptions): Promise<GatewayToolCallOutcome> {
    const { codexHome, environment, role, server } = options;
    const admission = readLocalAdmission(codexHome);
    const url = localSurfaceUrl(codexHome, role, server);
    if (!admission || !url) return { status: "gateway_not_installed" };

    let launch: ReturnType<typeof issueLaunchGrant>;
    try {
        launch = issueLaunchGrant({
            env: { ...environment, HOME: environment.HOME?.trim() || homedir(), CODEX_HOME: codexHome },
            launchDirectory: options.checkout,
            role
        });
    } catch {
        return { status: "workspace_not_admitted" };
    }

    const client = new Client({ name: options.clientName, version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${admission.key}` } } });
    const deadline = AbortSignal.timeout(options.timeoutMs);
    const requestOptions = { timeout: options.timeoutMs, signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline };
    const startedAt = performance.now();
    try {
        await client.connect(transport, requestOptions);
        const answer = await client.callTool(
            { name: options.tool, arguments: { ...options.arguments }, _meta: { [SESSION_GRANT_META_KEY]: launch.grant } },
            CallToolResultSchema,
            requestOptions
        );
        return {
            status: "answered",
            result: CallToolResultSchema.parse(answer),
            workspace: launch.workspace,
            durationMs: Math.round(performance.now() - startedAt)
        };
    } catch (error) {
        return { status: refusalOf(error) };
    } finally {
        await closeToolDiscoverySession(client, transport);
    }
}
