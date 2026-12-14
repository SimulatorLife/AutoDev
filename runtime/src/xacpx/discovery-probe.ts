import { rmSync } from "node:fs";
import path from "node:path";

import { createShortTemporaryDirectory } from "../shared/short-temporary-directory.ts";
import { XacpxSessionManager } from "./manager.ts";
import { startXacpxOrchestrationIpcServer } from "./orchestration-ipc.ts";

/**
Catalogue discovery must never register a coordinator against the live
Router or depend on its startup order. The installer probe and the live
gateway catalogue controller use this private discovery-only instance of the
canonical orchestration IPC server. A short physical path also fits macOS's
Unix socket path limit.
*/
export async function startXacpxDiscoveryProbe(
    workspace: string,
    repositoryRoot: string,
    catalog?: {
        readonly readProviderCatalogSnapshot?: () => unknown;
        readonly readModelCatalog?: () => unknown;
    }
): Promise<{ socketPath: string; close(): Promise<void> }> {
    const directory = createShortTemporaryDirectory("adxp-", Buffer.byteLength(`${path.sep}ipc.sock`));
    const socketPath = path.join(directory, "ipc.sock");
    try {
        const ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            manager: new XacpxSessionManager(),
            discoveryOnly: true,
            authorizedWorkspaceRoot: workspace,
            repositoryRoot,
            ...(catalog?.readProviderCatalogSnapshot && { readProviderCatalogSnapshot: catalog.readProviderCatalogSnapshot }),
            ...(catalog?.readModelCatalog && { readModelCatalog: catalog.readModelCatalog })
        });
        return {
            socketPath,
            async close() {
                try {
                    await ipc.close();
                } finally {
                    rmSync(directory, { recursive: true, force: true });
                }
            }
        };
    } catch (error) {
        rmSync(directory, { recursive: true, force: true });
        throw error;
    }
}
