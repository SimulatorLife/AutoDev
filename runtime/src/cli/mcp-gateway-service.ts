/**
The AutoDev MCP gateway's process entry point.

The gateway service is a hosted process: launchd starts it, the installer
reconciles it, and the readiness check probes it. Those three callers reach
this module by path, so the module is a composition root rather than a
library: it is the one place that binds the platform layer's gateway service
to the Router layer's XACPX discovery gateway, which the platform layer may
not depend on itself.
*/
// Keep the service import in the same materialized generation as this entrypoint.
import {
    defaultMcpGatewayDependencies,
    ensureMcpGateway,
    isMcpGatewayReady,
    runMcpGatewayDaemon,
    type ServicePaths
} from "@simulatorlife/autodev-runtime/platform";
import { z } from "zod";

import { withXacpxDiscoveryProbe } from "../router/xacpx-discovery.ts";
import { isEntryPoint } from "../shared/entry-point.ts";

if (isEntryPoint(import.meta.url)) {
    const [mode, repositoryRoot, home, codexHome] = process.argv.slice(2);
    if (!repositoryRoot || !home || !codexHome) throw new Error("Expected gateway mode and install paths");
    if (!process.env.AUTODEV_REPO_ROOT) process.env.AUTODEV_REPO_ROOT = repositoryRoot;
    const paths: ServicePaths = { repositoryRoot, home, codexHome };
    const dependencies = { ...defaultMcpGatewayDependencies(), discoveryProbe: withXacpxDiscoveryProbe };
    if (mode === "run") {
        process.exitCode = await runMcpGatewayDaemon(paths, process.env, { discoveryProbe: withXacpxDiscoveryProbe });
    } else if (mode === "check") {
        process.exitCode = (await isMcpGatewayReady(paths, dependencies)) ? 0 : 1;
    } else if (mode === "reconcile") {
        try {
            await ensureMcpGateway(paths, process.env, undefined, dependencies);
        } catch (error) {
            // Only locally constructed errors are printed; subprocess failures may
            // carry sensitive output.
            const isSafe = error instanceof Error && !("stdout" in error) && !("stderr" in error) && !(error instanceof z.ZodError);
            process.stderr.write((isSafe ? error.message : "MCP gateway setup failed; inspect local configuration") + "\n");
            process.exitCode = 1;
        }
    } else throw new Error("Invalid MCP gateway mode");
}
