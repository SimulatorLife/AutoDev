/**
ACP executor identity and lookup, shared by the ACP launch profiles and the
Router's provider checks so both name the same executor and find the same file.
*/

import { existsSync } from "node:fs";
import path from "node:path";

import { findAgyBinary, findClaudeBinary, findCodexBinary, findCopilotBinary, findMcodeBinary, findRuntimePackageBin } from "./executables.ts";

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
The ACP executor each provider is served by, as an operator would type it.
*/
const ACP_EXECUTOR_COMMANDS: Readonly<Record<AcpProviderId, string>> = {
    claude: "claude-agent-acp",
    antigravity: "agy",
    copilot: "copilot",
    mcode: "mcode",
    codex: "codex-acp"
};

export function acpExecutorCommand(provider: AcpProviderId): string {
    return ACP_EXECUTOR_COMMANDS[provider];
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
resolve through the same protected dependency closure.
*/
export function findAcpExecutor(provider: AcpProviderId, environment: NodeJS.ProcessEnv = process.env): AcpExecutor | null {
    const runtimeAdapter = (packageName: string): AcpExecutor | null => {
        const entry = findRuntimePackageBin(packageName, ACP_EXECUTOR_COMMANDS[provider]);
        return entry && existsSync(entry) ? { program: process.execPath, programArgs: [entry] } : null;
    };
    const vendorCli = (program: string | null): AcpExecutor | null => (program ? { program, programArgs: [] } : null);
    // The adapters pin the versions XACPX's adapter catalog names; the
    // Runtime package manifest owns them.
    const lookups: Record<AcpProviderId, () => AcpExecutor | null> = {
        claude: () => (findClaudeBinary(environment) ? runtimeAdapter("@agentclientprotocol/claude-agent-acp") : null),
        codex: () => {
            try {
                return findCodexBinary(environment) ? runtimeAdapter("@agentclientprotocol/codex-acp") : null;
            } catch {
                return null;
            }
        },
        antigravity: () => vendorCli(findAgyBinary(environment)),
        copilot: () => vendorCli(findCopilotBinary(environment)),
        mcode: () => vendorCli(findMcodeBinary(environment))
    };
    return lookups[provider]();
}
