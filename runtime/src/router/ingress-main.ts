#!/usr/bin/env node

/**
Stable launchd entrypoint. Install this file and its local ingress modules
in an immutable release; never run it from a mutable checkout in production.
Worker code is loaded only in independently spawned child processes.
*/
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { startRouterIngressProcess } from "./ingress-process.ts";
import { ManagedTransportReadiness } from "./managed-transport-readiness.ts";

if (isEntryPoint(import.meta.url)) {
    void (async () => {
        try {
            const handle = await startRouterIngressProcess(process.env, new ManagedTransportReadiness());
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
