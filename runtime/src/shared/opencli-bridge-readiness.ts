/**
Machine-level readiness for the upstream OpenCLI Browser Bridge.
No browser commands or tab binding.
*/
import type * as daemonClient from "@jackwener/opencli/browser/daemon-client";

type OpencliDaemon = typeof daemonClient;

/**
Why a connected browser integration cannot serve AutoDev. Each cause has its
own route out, so the installer can name the one that applies instead of one
generic remedy.
*/
export type OpencliBrowserBridgeIncompatibility =
    // The pinned OpenCLI package could not be loaded at all.
    | "bridge_module"
    // The connected extension predates the command journal.
    | "extension_too_old"
    // The connected extension does not implement explicit conversation binding.
    | "extension_unqualified"
    // More than one Chrome profile runs the bridge, so identity is ambiguous.
    | "ambiguous_profile";

export type OpencliBrowserBridgeReadiness =
    | { readonly state: "ready"; readonly detail: string; readonly contextId: string; readonly extensionVersion?: string }
    | { readonly state: "on_demand" | "not_connected"; readonly detail: string; readonly extensionVersion?: string }
    | {
          readonly state: "incompatible";
          readonly detail: string;
          readonly extensionVersion?: string;
          readonly cause: OpencliBrowserBridgeIncompatibility;
      };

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
        // Two profiles running the bridge is not a closed Chrome: the machine
        // cannot name one browser identity, so it is an incompatibility the
        // operator has to resolve, not a transient state to warn about.
        if (health.state === "profile-required") {
            return {
                state: "incompatible",
                detail: "More than one Chrome profile runs the OpenCLI Browser Bridge; keep it enabled in exactly one.",
                cause: "ambiguous_profile",
                ...observedExtensionVersion(health.status?.extensionVersion)
            };
        }
        return {
            state: "not_connected",
            detail: `Browser Bridge ${health.state}. Open Chrome with the OpenCLI Browser Bridge extension enabled.`,
            ...observedExtensionVersion(health.status?.extensionVersion)
        };
    }
    const { extensionVersion, extensionCompatRange } = health.status ?? {};
    if (!daemon.supportsCommandJournal(extensionVersion, extensionCompatRange)) {
        return {
            state: "incompatible",
            detail: `The Browser Bridge extension ${extensionVersion ?? "(unknown version)"} predates command journaling (${daemon.MIN_JOURNAL_EXTENSION_VERSION}); update it in Chrome.`,
            cause: "extension_too_old",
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
