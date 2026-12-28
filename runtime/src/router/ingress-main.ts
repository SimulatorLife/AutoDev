#!/usr/bin/env node

/**
Stable launchd entrypoint. Install this file and its local ingress modules
in an immutable release; never run it from a mutable checkout in production.
Worker code is loaded only in independently spawned child processes.
*/
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { enableRuntimeCompileCache } from "../shared/compile-cache.ts";

if (isEntryPoint(import.meta.url)) {
    void (async () => {
        try {
            enableRuntimeCompileCache();
            const [{ startRouterIngressProcess }, { ManagedTransportReadiness }, { HostPressureMonitor }] = await Promise.all([
                import("./ingress-process.ts"),
                import("./managed-transport-readiness.ts"),
                import("../shared/host-pressure/host-pressure-monitor.ts")
            ]);
            const handle = await startRouterIngressProcess(process.env, new ManagedTransportReadiness(), new HostPressureMonitor());
            const shutdown = () => {
                void handle.close().finally(() => process.exit(0));
            };
            process.once("SIGINT", shutdown);
            process.once("SIGTERM", shutdown);
        } catch (error) {
            process.stderr.write("Ingress startup failed: " + errorMessage(error) + "\n");
            process.exitCode = 1;
        }
    })();
}
