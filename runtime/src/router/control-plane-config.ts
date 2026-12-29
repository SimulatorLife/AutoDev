/**
Shared listener resolution for the Router Control API HTTP server.
Used identically by the standalone Router process (`server.ts`) and the
long-lived ingress supervisor (`ingress-main.ts`) so `:4101` obeys one policy.
*/

import { type EndpointHost, type ListenerPort, resolveServiceHost, resolveServicePort } from "@simulatorlife/autodev-core";

export function isControlApiPath(pathname: string): boolean {
    return pathname.startsWith("/control/");
}

export interface ControlApiListenerConfig {
    readonly host: EndpointHost;
    readonly port: ListenerPort;
}

/**
Resolve the optional standalone Control API HTTP listener address, or `null`
when disabled or implicitly suppressed on non-default Router ports.
*/
export function configuredControlApiListener(routerPort: number, environment: NodeJS.ProcessEnv = process.env): ControlApiListenerConfig | null {
    if (environment.AUTODEV_CONTROL_API_DISABLED === "1" || environment.AUTODEV_CONTROL_API_LISTEN_HOST === "none") {
        return null;
    }
    // Only bind the default port 4101 when running on standard router port 4100 or when explicitly configured.
    if (routerPort !== 4100 && !environment.AUTODEV_CONTROL_API_LISTEN_HOST) {
        return null;
    }
    const host = resolveServiceHost(environment.AUTODEV_CONTROL_API_LISTEN_HOST, "0.0.0.0", "AUTODEV_CONTROL_API_LISTEN_HOST");
    // Port 0 asks the operating system for a free port, and ingress reads the
    // bound address back from the server.
    const port = resolveServicePort(environment.AUTODEV_CONTROL_API_LISTEN_PORT, {
        kind: "listener",
        name: "AUTODEV_CONTROL_API_LISTEN_PORT",
        fallback: 4101,
        allowEphemeral: true
    });
    return { host, port };
}
