import { homedir } from "node:os";
import path from "node:path";

import {
    CONTROL_API_MCPS_SCHEMA_ID,
    controlApiMcpsResponseSchema,
    type ControlApiMcpGateway,
    type ControlApiMcpsResponse,
    type McpServerApprovedCatalogue,
    type McpServerResource
} from "@simulatorlife/autodev-core";
import { RuleSyncRepository } from "@simulatorlife/autodev-data";
import {
    commandCatalogueHomes,
    isMcpGatewayReady,
    MCP_GATEWAY_LABEL,
    mcpGatewayRoleSurfaceUrl,
    mcpGatewaySurfaceStatus,
    publishedCommandCatalogueApproval,
    readMcpGatewayState,
    type McpGatewayState
} from "@simulatorlife/autodev-runtime/platform";
import { MCP_SERVER_COMMANDS } from "@simulatorlife/autodev-runtime/shared/tool-names";

import { configuredRoleExposure } from "./role-exposure.ts";

const MCP_CATALOG_COLLATOR = new Intl.Collator();

function commandCatalogueApprovals(repositoryRoot: string, environment: NodeJS.ProcessEnv, home: string): readonly McpServerApprovedCatalogue[] {
    return commandCatalogueHomes(environment, home).map((runtimeHome) => {
        const publication = publishedCommandCatalogueApproval(repositoryRoot, runtimeHome);
        return {
            home: runtimeHome,
            state: publication.state,
            approvedDigest: publication.approvedDigest,
            proposedDigest: publication.proposedDigest,
            approvedPath: publication.approvedPath
        };
    });
}

/**
The shared MCP gateway as the installer projected it and the Runtime
observes it.
*/
async function mcpGatewayView(repositoryRoot: string, codexHome: string, home: string): Promise<ControlApiMcpGateway> {
    const paths = { home, codexHome, repositoryRoot };
    let state: McpGatewayState | undefined;
    let error: string | null = null;
    try {
        state = readMcpGatewayState(codexHome);
    } catch {
        error = "The MCP gateway state could not be read.";
    }
    let surfaces: ReturnType<typeof mcpGatewaySurfaceStatus> | null = null;
    try {
        surfaces = mcpGatewaySurfaceStatus(paths, state);
    } catch {
        error ??= "The MCP gateway role policy could not be read.";
    }
    const port = state?.mcpPort ?? null;
    const roles = surfaces?.roles ?? state?.roles ?? [];
    return {
        label: MCP_GATEWAY_LABEL,
        installed: state !== undefined,
        ready: state !== undefined && (await isMcpGatewayReady(paths)),
        port,
        readinessUrl: port === null ? null : `http://127.0.0.1:${port}/readyz`,
        generation: state?.generation ?? null,
        workspace: surfaces?.workspace ?? state?.workspace ?? null,
        role: surfaces?.role ?? state?.role ?? "",
        roles,
        surfaces:
            port === null
                ? []
                : roles.map((role) => ({
                      role,
                      url: mcpGatewayRoleSurfaceUrl(port, role)
                  })),
        reviewed: surfaces?.reviewed ?? {},
        grants: surfaces?.grants ?? {},
        error
    };
}

/**
Read the canonical MCP declaration, its role exposure, and the gateway's
workspace-scoped trust state. Runtime observations and applied configuration
remain on their own resources.
*/
export async function readMcpCatalog(repositoryRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<ControlApiMcpsResponse> {
    const home = environment.HOME?.trim() || homedir();
    const codexHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    const gateway = await mcpGatewayView(repositoryRoot, codexHome, home);
    const repository = new RuleSyncRepository(repositoryRoot);
    const state = repository.loadMcpState();
    // Read the revision beside the declaration it belongs to.
    const revision = repository.loadMcpRevision().revision;
    if (state.valid !== true) {
        return controlApiMcpsResponseSchema.parse({
            schema: CONTROL_API_MCPS_SCHEMA_ID,
            source: state.source,
            revision,
            readOnly: false,
            valid: state.valid,
            issues: state.issues,
            servers: [],
            gateway
        });
    }

    const exposures = configuredRoleExposure("mcp");
    const rolesByServer = new Map(exposures.map(({ name, roles }) => [name, roles]));
    const declaredNames = new Set(state.servers.map((server) => server.name));
    const approvedCatalogues = commandCatalogueApprovals(repositoryRoot, environment, home);
    const declared = state.servers.map((server) => ({
        ...server,
        declared: true,
        roles: rolesByServer.get(server.name) ?? [],
        ...(server.name === MCP_SERVER_COMMANDS && { approvedCatalogues })
    }));
    const unbackedRoleExposures: McpServerResource[] = exposures
        .filter(({ name }) => !declaredNames.has(name))
        .map(({ name, roles }) => ({
            name,
            enabled: null,
            transport: "unknown",
            targetOverrides: [],
            declared: false,
            roles
        }));
    return controlApiMcpsResponseSchema.parse({
        schema: CONTROL_API_MCPS_SCHEMA_ID,
        source: state.source,
        revision,
        readOnly: false,
        valid: state.valid,
        issues: state.issues,
        servers: [...declared, ...unbackedRoleExposures].sort((left, right) => MCP_CATALOG_COLLATOR.compare(left.name, right.name)),
        gateway
    });
}
