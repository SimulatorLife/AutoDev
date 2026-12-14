import { Cli } from "incur";

import { createGatewayCli, createPlaytestCli, createQualifyCli } from "./diagnostics.ts";
import { createInstallCli, createLeaseCli, createRouterCli, createXacpxRecoveryCli } from "./lifecycle.ts";
import { createCheckCli, createConfigCli, createRenderCli, createRepositoryCli, createWorkspacesCli } from "./setup.ts";
import { registerHostAdminCliPolicy } from "../policy-metadata.ts";

export interface HostAdminOperationsOptions {
    readonly mcpVisible?: boolean;
}

/**
Compose the canonical host workflows for the authenticated Control API.
MCP visibility is enabled only for an actor admitted by the host-admin policy.
*/
export function createHostAdminOperationsCli({ mcpVisible = false }: HostAdminOperationsOptions = {}) {
    const host = Cli.create("host", {
        description: "Manage AutoDev host workflows with the host-admin capability.",
        ...(mcpVisible ? {} : { mcp: false })
    })
        .command(createCheckCli(mcpVisible))
        .command(createConfigCli(mcpVisible))
        .command(createWorkspacesCli(mcpVisible))
        .command(createRenderCli(mcpVisible))
        .command(createRepositoryCli(mcpVisible))
        .command(createRouterCli(undefined, mcpVisible))
        .command(createInstallCli(undefined, mcpVisible))
        .command(createLeaseCli(undefined, mcpVisible))
        .command(createGatewayCli(undefined, mcpVisible))
        .command(createPlaytestCli(undefined, mcpVisible))
        .command(createQualifyCli(undefined, mcpVisible))
        .command(createXacpxRecoveryCli(undefined, mcpVisible));

    registerHostAdminCliPolicy(host);
    return host;
}
