/**
The external workspace binding store one installation keeps.

The Runtime writes it under the gateway's own private directory, at the
documented `external-workspaces.json` name, beside the gateway's other
private files.
*/
import path from "node:path";

import { mcpGatewayDirectory } from "../../src/shared/local-admission.ts";

/**
Where one installation's external workspace bindings are stored.
*/
export function externalWorkspacesStorePath(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), "external-workspaces.json");
}
