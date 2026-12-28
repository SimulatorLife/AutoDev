#!/usr/bin/env node

/**
Stable worker entrypoint. A published Runtime release runs this file; the
worker it starts owns the router's listeners and its lifecycle.
*/
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";

import { enableRuntimeCompileCache } from "../shared/compile-cache.ts";
import { errorMessage } from "../shared/error-message.ts";
import { reportWorkerStartupStage } from "./worker-startup.ts";

if (isEntryPoint(import.meta.url)) {
    void (async () => {
        // Report a real bootstrap boundary before loading the router, XACPX
        // and provider graph. The supervisor's absolute deadline is unchanged.
        reportWorkerStartupStage("module_load_started");
        enableRuntimeCompileCache();
        const [{ ManagedTransportReadiness }, { startRouterServer }] = await Promise.all([
            import("./managed-transport-readiness.ts"),
            import("./server-api.ts")
        ]);
        reportWorkerStartupStage("module_loaded");
        reportWorkerStartupStage("listener_start");
        startRouterServer({ exit: (code) => process.exit(code), managedTransportReadiness: new ManagedTransportReadiness() });
    })().catch((error: unknown) => {
        // The supervisor owns retry/backoff; a failed worker cannot announce
        // readiness or stay alive as a half-initialized generation.
        process.stderr.write(`Router worker startup failed: ${errorMessage(error)}\n`);
        process.exit(1);
    });
}
