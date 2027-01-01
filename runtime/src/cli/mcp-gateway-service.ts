/**
The AutoDev MCP gateway's process entry point.

The gateway service is a hosted process: launchd starts it, the installer
reconciles it, and the readiness check probes it. Those three callers reach
this module by path, so the module is a composition root rather than a
library: it is the one place that binds the platform layer's gateway service
to the Router layer's XACPX discovery gateway, which the platform layer may
not depend on itself.
*/
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Keep the service import in the same materialized generation as this entrypoint.
import {
    commandsServiceHostDirectory,
    defaultMcpGatewayDependencies,
    ensureMcpGateway,
    installedServiceRunner,
    isCommandsServiceHostReady,
    isMcpGatewayReady,
    readCommandsServiceHostState,
    runMcpGatewayDaemon,
    type ServicePaths,
    withInstallLock
} from "@simulatorlife/autodev-runtime/platform";
import { z } from "zod";

import { createGatewayGoalStore } from "../mcp/gateway-goal-store.ts";
import { withXacpxDiscoveryProbe } from "../router/xacpx-discovery.ts";
import { isEntryPoint } from "../shared/entry-point.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";

/**
Only the installed generation may change the shared goal wire-format fence.
Hold both service reconciliation locks while checking committed readiness;
a staged candidate or an older Commands owner cannot authorize the change.
*/
export async function reconcileInstalledGoalMutationFormat(
    paths: ServicePaths,
    format: "current" | "legacy",
    dependencies: {
        readonly runningRunner: string;
        readonly isGatewayReady: (selected: ServicePaths) => Promise<boolean>;
        readonly isCommandsReady: (selected: ServicePaths) => Promise<boolean>;
    }
): Promise<void> {
    const { codexHome } = paths;
    await withInstallLock(commandsServiceHostDirectory(codexHome), () =>
        withInstallLock(mcpGatewayDirectory(codexHome), async () => {
            const gatewayRunner = () => installedServiceRunner(paths, "cli/mcp-gateway-service.ts");
            const commandsRunner = installedServiceRunner(paths, "cli/commands-service.ts");
            const state = readCommandsServiceHostState(codexHome);
            if (
                dependencies.runningRunner !== gatewayRunner() ||
                state?.runner !== commandsRunner ||
                !(await dependencies.isCommandsReady(paths)) ||
                !(await dependencies.isGatewayReady(paths)) ||
                dependencies.runningRunner !== gatewayRunner()
            ) {
                throw new Error("Goal mutation history requires both committed services to run the current installed Runtime.");
            }
            const store = createGatewayGoalStore(codexHome);
            if (format === "current") store.activateMutationHistory();
            else store.compactMutationHistoryForLegacyReaders();
        })
    );
}

async function runMode(): Promise<number> {
    const [mode, repositoryRoot, home, codexHome] = process.argv.slice(2);
    if (!mode || !repositoryRoot || !home || !codexHome) throw new Error("Expected gateway mode and install paths");
    if (!process.env.AUTODEV_REPO_ROOT) process.env.AUTODEV_REPO_ROOT = repositoryRoot;
    const paths: ServicePaths = { repositoryRoot, home, codexHome };
    const dependencies = { ...defaultMcpGatewayDependencies(), discoveryProbe: withXacpxDiscoveryProbe };
    if (mode === "run") {
        return runMcpGatewayDaemon(paths, process.env, { discoveryProbe: withXacpxDiscoveryProbe });
    }
    if (mode === "check") {
        return (await isMcpGatewayReady(paths, dependencies)) ? 0 : 1;
    }
    if (["reconcile", "activate-goal-history", "prepare-legacy-goal-history"].includes(mode)) {
        try {
            if (mode === "reconcile") await ensureMcpGateway(paths, process.env, undefined, dependencies);
            else
                await reconcileInstalledGoalMutationFormat(paths, mode === "activate-goal-history" ? "current" : "legacy", {
                    runningRunner: realpathSync(fileURLToPath(import.meta.url)),
                    isGatewayReady: (selected) => isMcpGatewayReady(selected, dependencies),
                    isCommandsReady: (selected) => isCommandsServiceHostReady(selected)
                });
            return 0;
        } catch (error) {
            // Only locally constructed errors are printed; subprocess failures may
            // carry sensitive output.
            const isSafe = error instanceof Error && !("stdout" in error) && !("stderr" in error) && !(error instanceof z.ZodError);
            process.stderr.write((isSafe ? error.message : "MCP gateway setup failed; inspect local configuration") + "\n");
            return 1;
        }
    }
    throw new Error("Invalid MCP gateway mode");
}

function setExitCode(code: number): void {
    process.exitCode = code;
}

if (isEntryPoint(import.meta.url)) setExitCode(await runMode());
