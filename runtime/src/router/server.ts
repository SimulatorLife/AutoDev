#!/usr/bin/env node

/**
Stable worker entrypoint. A published Runtime release runs this file; the
worker it starts owns the router's listeners and its lifecycle.
*/
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";

import { ManagedTransportReadiness } from "./managed-transport-readiness.ts";
import { startRouterServer } from "./server-api.ts";

if (isEntryPoint(import.meta.url)) {
    startRouterServer({ exit: (code) => process.exit(code), managedTransportReadiness: new ManagedTransportReadiness() });
}
