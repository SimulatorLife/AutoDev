/**
The isolated XACPX coordinator probe, as the platform layer sees it.

The MCP gateway discovers the XACPX backend's published tools against a
private, discovery-only coordinator rather than against the live Router, so
catalogue discovery never registers a coordinator against the running service
and never depends on its startup order. Starting that coordinator belongs to
the XACPX layer, which the platform layer may not depend on, so the platform
layer states the probe it needs here and the composition root injects the
implementation that can reach the XACPX layer.
*/
export type XacpxDiscoveryProbe = <T>(
    workspace: string,
    repositoryRoot: string,
    environment: Record<string, string>,
    run: (environment: Record<string, string>) => Promise<T>
) => Promise<T>;
