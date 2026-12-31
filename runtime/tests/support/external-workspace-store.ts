/**
The external workspace binding store one installation keeps.

The Runtime writes it under the gateway's own private directory, at the
documented `external-workspaces.json` name, beside the gateway's other
private files.
*/
import { realpathSync } from "node:fs";
import path from "node:path";

import { type ExternalWorkspaceBinding, selectExternalWorkspace } from "../../src/mcp/external-workspace-state.ts";
import { mcpGatewayDirectory } from "../../src/shared/local-admission.ts";

/**
Where one installation's external workspace bindings are stored.
*/
export function externalWorkspacesStorePath(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), "external-workspaces.json");
}

/**
Select a workspace for one conversation, as the gateway does once its policy
has resolved the project. The gateway under test still applies its own policy to
the selection, so the workspace must be eligible there.
*/
export function selectFixtureWorkspace(options: {
    readonly codexHome: string;
    readonly conversationKey: string;
    readonly role: string;
    readonly workspace: string;
    readonly change?: boolean;
    readonly now?: number;
}): ExternalWorkspaceBinding {
    const { codexHome, workspace, ...selection } = options;
    const policy = { list: () => [], resolve: () => realpathSync(workspace), isEligible: () => true };
    return selectExternalWorkspace({ codexHome, policy }, { ...selection, nomination: workspace, canChange: () => true });
}
