import { readControlApiModelCatalog } from "../control-api/model-catalog.ts";
import { readControlApiProviderCatalogSnapshot } from "../control-api/provider-catalog.ts";
import type { XacpxDiscoveryProbe } from "../shared/xacpx-discovery.ts";
import { startXacpxDiscoveryProbe } from "../xacpx/discovery-probe.ts";

/**
The Router layer's gateway to the XACPX discovery probe.

The XACPX layer owns the discovery-only coordinator; this module owns the
environment the gateway's catalogue discovery runs under. The probe's socket
replaces the live Router socket for the duration of the run, so a coordinator
registered during discovery belongs to the probe rather than to the running
service.
*/
export const withXacpxDiscoveryProbe: XacpxDiscoveryProbe = async (workspace, repositoryRoot, environment, run) => {
    const probe = await startXacpxDiscoveryProbe(workspace, repositoryRoot, {
        readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
        readModelCatalog: readControlApiModelCatalog
    });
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
};
