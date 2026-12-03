import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { isRecord } from "@simulatorlife/autodev-core";

import { XacpxSessionManager } from "./manager.ts";
import { startXacpxOrchestrationIpcServer } from "./orchestration-ipc.ts";

export type XacpxPeerListingStatus = "ok" | "unsupported-rpc" | "tool-error" | "call-failed" | "invalid-result" | "unexpected-requests";

/**
Qualify the actual vendor tool, not just its advertised name. Both callers
use fresh scoped identities, so a nonempty list is an isolation failure.
Return only fixed diagnostic categories; upstream errors can contain secrets.
*/
export async function probeEmptyXacpxPeerList(
    client: Pick<Client, "callTool">,
    timeout: number,
    meta?: () => Record<string, unknown>
): Promise<XacpxPeerListingStatus> {
    try {
        const result = await client.callTool({ name: "peer_list", arguments: {}, ...(meta && { _meta: meta() }) }, undefined, { timeout });
        if (result.isError === true) {
            const unsupported =
                Array.isArray(result.content) &&
                result.content.some(
                    (entry: unknown) =>
                        isRecord(entry) &&
                        entry.type === "text" &&
                        typeof entry.text === "string" &&
                        /Unsupported XACPX orchestration RPC method: peer\.list\b/u.test(entry.text)
                );
            return unsupported ? "unsupported-rpc" : "tool-error";
        }
        const content = result.structuredContent;
        if (!isRecord(content) || !Array.isArray(content.requests)) return "invalid-result";
        return content.requests.length === 0 ? "ok" : "unexpected-requests";
    } catch {
        return "call-failed";
    }
}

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
