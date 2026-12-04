import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";

import { XacpxSessionManager } from "./manager.ts";
import { startXacpxOrchestrationIpcServer } from "./orchestration-ipc.ts";

/**
Catalogue discovery must never register a coordinator against the live
Router or depend on its startup order. Installer probes and live gateway
catalogue controllers use this private discovery-only instance of the
canonical orchestration IPC server. A short physical path also fits macOS's
Unix socket path limit.
*/
export async function startXacpxDiscoveryProbe(workspace: string, repositoryRoot: string): Promise<{ socketPath: string; close(): Promise<void> }> {
    const directory = realpathSync(mkdtempSync("/tmp/autodev-xacpx-probe-"));
    const socketPath = path.join(directory, "ipc.sock");
    try {
        const ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            manager: new XacpxSessionManager(),
            discoveryOnly: true,
            authorizedWorkspaceRoot: workspace,
            repositoryRoot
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

export async function withXacpxDiscoveryProbe<T>(
    workspace: string,
    repositoryRoot: string,
    environment: Record<string, string>,
    run: (environment: Record<string, string>) => Promise<T>
): Promise<T> {
    const probe = await startXacpxDiscoveryProbe(workspace, repositoryRoot);
    try {
        return await run({
            ...environment,
            XACPX_ORCHESTRATION_SOCKET: probe.socketPath,
            AUTODEV_XACPX_WORKSPACE: workspace,
            AUTODEV_XACPX_COORDINATOR_SESSION: "gateway:policy-probe"
        });
    } finally {
        await probe.close();
    }
}
