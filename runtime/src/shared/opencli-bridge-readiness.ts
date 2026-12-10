/**
Machine-level readiness for the upstream OpenCLI Browser Bridge.
No browser commands or tab binding.
*/
import type * as daemonClient from "@jackwener/opencli/browser/daemon-client";

type OpencliDaemon = typeof daemonClient;

export type OpencliBrowserBridgeReadiness =
    | { readonly state: "ready"; readonly detail: string; readonly contextId: string; readonly extensionVersion?: string }
    | { readonly state: "on_demand" | "not_connected" | "incompatible"; readonly detail: string; readonly extensionVersion?: string };

/**
The extension version the daemon reported, when it reported one. The operator
needs it to tell a stock bridge from the qualified one.
*/
function observedExtensionVersion(extensionVersion: string | null | undefined): { readonly extensionVersion?: string } {
    const version = extensionVersion?.trim();
    return version ? { extensionVersion: version } : {};
}

/**
Coordinate one daemon-only cold start. Neither a failed browser connection
nor a site challenge is permission to restart or select another browser.
*/
export function createOpencliBridgeReadiness(
    check: (contextId?: string) => Promise<OpencliBrowserBridgeReadiness>,
    startDaemon: (contextId?: string) => Promise<void>
): (contextId?: string) => Promise<OpencliBrowserBridgeReadiness> {
    let starting: Promise<void> | null = null;
    return async (contextId) => {
        const current = await check(contextId);
        if (current.state !== "on_demand") return current;
        starting ??= Promise.try(async () => {
            try {
                await startDaemon(contextId);
            } finally {
                starting = null;
            }
        });
        try {
            await starting;
        } catch {
            return { state: "not_connected", detail: "OpenCLI daemon startup failed. Inspect the native Browser Bridge." };
        }
        return check(contextId);
    };
}

export async function checkOpencliBrowserBridgeReadiness(
    daemon: Pick<OpencliDaemon, "getDaemonHealth" | "supportsCommandJournal" | "MIN_JOURNAL_EXTENSION_VERSION">,
    contextId?: string
): Promise<OpencliBrowserBridgeReadiness> {
    const health = await daemon.getDaemonHealth(contextId === undefined ? undefined : { contextId });
    if (health.state === "stopped") {
        return { state: "on_demand", detail: "The OpenCLI daemon starts with the gateway's first browser command." };
    }
    if (health.state !== "ready") {
        const hint =
            health.state === "profile-required"
                ? "More than one Chrome profile runs the OpenCLI Browser Bridge; keep it enabled in exactly one."
                : "Open Chrome with the OpenCLI Browser Bridge extension enabled.";
        return {
            state: "not_connected",
            detail: `Browser Bridge ${health.state}. ${hint}`,
            ...observedExtensionVersion(health.status?.extensionVersion)
        };
    }
    const { extensionVersion, extensionCompatRange } = health.status ?? {};
    if (!daemon.supportsCommandJournal(extensionVersion, extensionCompatRange)) {
        return {
            state: "incompatible",
            detail: `The Browser Bridge extension ${extensionVersion ?? "(unknown version)"} predates command journaling (${daemon.MIN_JOURNAL_EXTENSION_VERSION}); update it in Chrome.`,
            ...observedExtensionVersion(extensionVersion)
        };
    }
    const observedContextId = health.status.contextId?.trim();
    if (!observedContextId || (contextId !== undefined && contextId !== observedContextId)) {
        return {
            state: "not_connected",
            detail: "Browser Bridge did not confirm the required profile identity.",
            ...observedExtensionVersion(extensionVersion)
        };
    }
    return {
        state: "ready",
        contextId: observedContextId,
        detail: `Browser Bridge ${extensionVersion ?? ""} connected.`.replace("  ", " "),
        ...observedExtensionVersion(extensionVersion)
    };
}
