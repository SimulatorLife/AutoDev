#!/usr/bin/env node

/**
Stable launchd entrypoint. Install this file and its local ingress modules
in an immutable release; never run it from a mutable checkout in production.
Worker code is loaded only in independently spawned child processes.
*/
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { enableRuntimeCompileCache } from "../shared/compile-cache.ts";
import { onStopSignal } from "../shared/stop-signal.ts";

if (isEntryPoint(import.meta.url)) {
    void (async () => {
        // The ingress owns sockets and a worker before its startup is over, so
        // a stop is handled from here on, not only once it is serving.
        const stop = new AbortController();
        onStopSignal(() => stop.abort());
        try {
            enableRuntimeCompileCache();
            const [{ startRouterIngressProcess }, { ManagedTransportReadiness }, { HostPressureMonitor }, { runQuotaAxiPollRead }] =
                await Promise.all([
                    import("./ingress-process.ts"),
                    import("./managed-transport-readiness.ts"),
                    import("../shared/host-pressure/host-pressure-monitor.ts"),
                    import("./quota-poll.ts")
                ]);
            if (stop.signal.aborted) process.exit(0);
            const handle = await startRouterIngressProcess(
                process.env,
                new ManagedTransportReadiness(),
                new HostPressureMonitor(),
                stop.signal,
                runQuotaAxiPollRead
            );
            const exitWhenClosed = () => {
                void (async () => {
                    try {
                        await handle.close();
                    } catch (error) {
                        process.stderr.write("Ingress shutdown failed: " + errorMessage(error) + "\n");
                        process.exit(1);
                    }
                    process.exit(0);
                })();
            };
            if (stop.signal.aborted) exitWhenClosed();
            else stop.signal.addEventListener("abort", exitWhenClosed, { once: true });
        } catch (error) {
            // A stop cancels the starting worker, which ends startup with an error.
            if (stop.signal.aborted) process.exit(0);
            process.stderr.write("Ingress startup failed: " + errorMessage(error) + "\n");
            process.exitCode = 1;
        }
    })();
}
