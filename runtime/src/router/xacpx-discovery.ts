import type { XacpxDiscoveryProbe } from "../shared/xacpx-discovery.ts";

/**
The Router layer's gateway to the XACPX discovery probe.

The XACPX layer owns the discovery-only coordinator; this module owns the
environment the gateway's catalogue discovery runs under. The probe's socket
replaces the live Router socket for the duration of the run, so a coordinator
registered during discovery belongs to the probe rather than to the running
service.

Catalog and discovery modules are imported lazily on first probe invocation so
importing the gateway service entrypoint never forces `routing-state.ts` to
read `config/providers.jsonc` before runtime paths are supplied.
*/
export const withXacpxDiscoveryProbe: XacpxDiscoveryProbe = async (workspace, repositoryRoot, environment, run) => {
    const resolvedRepositoryRoot = environment.AUTODEV_REPO_ROOT?.trim() || repositoryRoot;
    if (resolvedRepositoryRoot && !process.env.AUTODEV_REPO_ROOT) {
        process.env.AUTODEV_REPO_ROOT = resolvedRepositoryRoot;
    }
    const [{ readControlApiModelCatalog }, { readControlApiProviderCatalogSnapshot }, { startXacpxDiscoveryProbe }] = await Promise.all([
        import("../control-api/model-catalog.ts"),
        import("../control-api/provider-catalog.ts"),
        import("../xacpx/discovery-probe.ts")
    ]);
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
