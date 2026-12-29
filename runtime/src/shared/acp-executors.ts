/**
ACP executor identity and lookup, shared by the ACP launch profiles and the
Router's provider checks so both name the same executor and find the same file.
*/

import { existsSync } from "node:fs";
import path from "node:path";

import { ANTIGRAVITY_PROVIDERS } from "@simulatorlife/autodev-core";

import {
    findAgyBinary,
    findClaudeBinary,
    findCodexBinary,
    findCopilotBinary,
    findMcodeBinary,
    findOpencliCommand,
    findRuntimePackageBin
} from "./executables.ts";
import { OPENCLI_PROVIDERS } from "./provider-model-ids.ts";

export const ACP_PROVIDER_IDS = ["claude", "antigravity", "copilot", "mcode", "codex"] as const;

export type AcpProviderId = (typeof ACP_PROVIDER_IDS)[number];

/**
The managed MiniMax Code account region: CLI login name and ACP/auth-store identifier.
*/
export const MCODE_MANAGED_REGION = { login: "global", native: "en" } as const;

/**
The AutoDev-managed MiniMax Code profile (`MINIMAX_DATA_DIR`) MiniMax turns run
against.
*/
export function mcodeManagedProfileDirectory(autodevHome: string): string {
    return path.join(autodevHome, "providers", "mcode");
}

/**
The AutoDev-managed MiniMax Code profile model-API providers hosted by MiniMax
Code run against. It is separate from the MiniMax profile because it carries
no MiniMax sign-in and a main agent trimmed to what model-API models can take.
*/
export function mcodeModelApiProfileDirectory(autodevHome: string): string {
    return path.join(autodevHome, "providers", "mcode-model-api");
}

/**
How a harness is executed, and so what its readiness means:

- `vendor-acp`: the vendor CLI itself is the ACP executor.
- `runtime-adapter`: a Runtime-shipped ACP adapter (`adapterPackage`) runs
  on top of the vendor CLI, so a visible vendor CLI is not adapter readiness.
- `browser-transport`: opencli drives a browser; it has no ACP executor.

`vendorCommand` is the executable an operator would type and `label` its
name in the product. `versionedRoutes` are the routing provider ids whose
CLI version is reported from this harness; no other route reports a CLI.
`locateVendor` is the raw shared lookup: an explicit override that names
something unusable may throw, and each caller decides how to report that.
*/
const VENDOR_ACP = "vendor-acp";

interface HarnessBase {
    readonly vendorCommand: string;
    readonly label: string;
    readonly versionedRoutes: readonly string[];
}

type AcpHarness = HarnessBase & {
    readonly locateVendor: (environment: NodeJS.ProcessEnv) => string | null;
    /**
    The ACP executor's name as an operator would type it.
    */
    readonly executorCommand: string;
} & (
        | { readonly kind: typeof VENDOR_ACP }
        | {
              readonly kind: "runtime-adapter";
              readonly adapterPackage: string;
          }
    );

// The adapters pin the versions XACPX's adapter catalog names; the Runtime
// package manifest owns them.
const ACP_HARNESSES: Readonly<Record<AcpProviderId, AcpHarness>> = {
    claude: {
        kind: "runtime-adapter",
        vendorCommand: "claude",
        label: "Claude Code",
        versionedRoutes: ["claude"],
        executorCommand: "claude-agent-acp",
        adapterPackage: "@agentclientprotocol/claude-agent-acp",
        locateVendor: findClaudeBinary
    },
    codex: {
        kind: "runtime-adapter",
        vendorCommand: "codex",
        label: "Codex",
        versionedRoutes: ["codex"],
        executorCommand: "codex-acp",
        adapterPackage: "@agentclientprotocol/codex-acp",
        locateVendor: findCodexBinary
    },
    antigravity: {
        kind: VENDOR_ACP,
        vendorCommand: "agy",
        label: "Antigravity",
        versionedRoutes: ANTIGRAVITY_PROVIDERS,
        executorCommand: "agy",
        locateVendor: findAgyBinary
    },
    copilot: {
        kind: VENDOR_ACP,
        vendorCommand: "copilot",
        label: "Copilot",
        versionedRoutes: ["copilot"],
        executorCommand: "copilot",
        locateVendor: findCopilotBinary
    },
    mcode: {
        kind: VENDOR_ACP,
        vendorCommand: "mcode",
        label: "MiniMax",
        versionedRoutes: ["minimax"],
        executorCommand: "mcode",
        locateVendor: findMcodeBinary
    }
};

/**
opencli is a versioned package dependency driving a browser, with no ACP
provider identity.
*/
const OPENCLI_HARNESS: HarnessBase & { readonly kind: "browser-transport" } = {
    kind: "browser-transport",
    vendorCommand: "opencli",
    label: "opencli",
    versionedRoutes: [...OPENCLI_PROVIDERS]
};

/**
The routes whose CLI version is reported, in descriptor order.
*/
export const VERSIONED_PROVIDER_ROUTES: readonly string[] = [
    ...Object.values(ACP_HARNESSES).flatMap((harness) => harness.versionedRoutes),
    ...OPENCLI_HARNESS.versionedRoutes
];

/**
The vendor CLI binary of an ACP provider, or null when it is not installed.
An unusable explicit override throws where the shared lookup throws.
*/
export function findVendorCliBinary(provider: AcpProviderId, environment: NodeJS.ProcessEnv = process.env): string | null {
    return ACP_HARNESSES[provider].locateVendor(environment);
}

export function acpExecutorCommand(provider: AcpProviderId): string {
    return ACP_HARNESSES[provider].executorCommand;
}

/**
Normalize the routing provider id of a provider that runs in its own agent
harness (e.g. `antigravity-gemini` or `minimax`) onto its underlying ACP
executor identity. A model-API provider has no harness of its own: its
executor is the host the operator chose, which `RoutingPolicy.acpExecutorFor`
resolves.
*/
export function resolveAcpProviderId(provider: string): AcpProviderId | null {
    if (provider === "claude") return "claude";
    if (provider === "antigravity" || provider.startsWith("antigravity-")) {
        return "antigravity";
    }
    if (provider === "copilot") return "copilot";
    if (provider === "mcode" || provider === "minimax") return "mcode";
    if (provider === "codex") return "codex";
    return null;
}

export interface AcpExecutor {
    readonly program: string;
    readonly programArgs: readonly string[];
}

/**
How to start each provider's ACP executor, or null when it is not
installed. A Runtime-shipped adapter is read from the Runtime's own
dependency tree and run with the Runtime's Node, so neither a shell PATH
nor a package-manager shim chooses what runs. Package-managed vendor CLIs
resolve through the same protected dependency closure. `findAdapterEntry`
is the adapter lookup, injectable so a test can say the adapter is missing
without touching the dependency tree.
*/
export function findAcpExecutor(
    provider: AcpProviderId,
    environment: NodeJS.ProcessEnv = process.env,
    findAdapterEntry: typeof findRuntimePackageBin = findRuntimePackageBin
): AcpExecutor | null {
    const harness = ACP_HARNESSES[provider];
    let vendorBinary: string | null;
    try {
        vendorBinary = harness.locateVendor(environment);
    } catch {
        return null;
    }
    if (!vendorBinary) return null;
    if (harness.kind === VENDOR_ACP) return { program: vendorBinary, programArgs: [] };
    const entry = findAdapterEntry(harness.adapterPackage, harness.executorCommand);
    return entry && existsSync(entry) ? { program: process.execPath, programArgs: [entry] } : null;
}

/**
How a provider's CLI is run to read its version: `command` is the name an
operator would type, `program` and `args` are what is executed.
*/
export interface ProviderCliCommand {
    readonly command: string;
    readonly program: string;
    readonly args: readonly string[];
}

/**
The executable identity (name and product label) of the CLI serving a
versioned provider route, or null for any route the descriptors do not
list (model-API providers choose their host through the routing policy).
*/
export function providerCliIdentity(provider: string): { readonly command: string; readonly label: string } | null {
    const harness = versionedHarness(provider);
    return harness ? { command: harness.vendorCommand, label: harness.label } : null;
}

function versionedHarness(provider: string): AcpHarness | typeof OPENCLI_HARNESS | null {
    if (OPENCLI_HARNESS.versionedRoutes.includes(provider)) return OPENCLI_HARNESS;
    return Object.values(ACP_HARNESSES).find((harness) => harness.versionedRoutes.includes(provider)) ?? null;
}

/**
Where the vendor/package CLI of a versioned route is, or null when it has
none or is not installed (an unusable explicit override counts as not
installed). This is the CLI whose version is observed; it says nothing
about whether the ACP adapter is ready.
*/
export function locateProviderCli(provider: string, environment: NodeJS.ProcessEnv = process.env): ProviderCliCommand | null {
    const harness = versionedHarness(provider);
    if (!harness) return null;
    if (harness.kind === "browser-transport") {
        const command = findOpencliCommand(environment);
        return command ? { command: harness.vendorCommand, program: command.command, args: command.args } : null;
    }
    try {
        const binary = harness.locateVendor(environment);
        return binary ? { command: harness.vendorCommand, program: binary, args: [] } : null;
    } catch {
        return null;
    }
}
