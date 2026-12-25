/**
Review identity and effective grant selection for the managed MCP gateway.
*/
import { createHash } from "node:crypto";

// Upstream `@ganglion/xacpx` peer delegation RPC tools exposed by `xacpx mcp-stdio`.
export const REQUIRED_XACPX_PEER_TOOLS = [
    "peer_delegate",
    "peer_approve",
    "peer_watch",
    "peer_confirm",
    "peer_cancel",
    "peer_list",
    "peer_get"
] as const;

// Native XACPX lifecycle required for a delegation-owning role. Discovery
// of unrelated task tools alone is not proof that a child can be delegated,
// observed, retrieved, peer-delegated, and cancelled.
const REQUIRED_XACPX_MESSAGE_TOOLS = ["agent_list", "agent_send", "agent_message_get"] as const;

export const REQUIRED_XACPX_TOOLS = [
    "delegate_request",
    "delegate_batch",
    "provider_eligibility",
    "task_get",
    "task_list",
    "task_watch",
    "task_cancel",
    ...REQUIRED_XACPX_PEER_TOOLS,
    ...REQUIRED_XACPX_MESSAGE_TOOLS
] as const;

export function missingRequiredTools(required: readonly string[], tools: readonly string[] | undefined): string[] {
    const discovered = new Set(tools);
    return required.filter((tool) => !discovered.has(tool));
}

export function missingRequiredXacpxTools(tools: readonly string[] | undefined): string[] {
    return missingRequiredTools(REQUIRED_XACPX_TOOLS, tools);
}

/**
The servers a role's contract grants that the gateway cannot offer, and the
credentials each one is missing.

A server whose credential is not configured is left out rather than offered
and failing at call time: that is the fail-closed behaviour. The omission
has to be reported, because a silently absent server is indistinguishable
from a server that was never declared, and the operator can only fix what
they can see. The names are credential names, never values.
*/
export function unavailableServers(options: {
    readonly catalogue: Record<string, Record<string, unknown>>;
    readonly roleAllowedServers: ReadonlySet<string>;
    readonly requiredSecretNames: (server: string, descriptor: Record<string, unknown>) => readonly string[];
    readonly hasSecret: (name: string) => boolean;
}): Map<string, string[]> {
    const unavailable = new Map<string, string[]>();
    for (const [server, descriptor] of Object.entries(options.catalogue)) {
        if (!options.roleAllowedServers.has(server)) continue;
        const missing = options.requiredSecretNames(server, descriptor).filter((name) => !options.hasSecret(name));
        if (missing.length > 0) unavailable.set(server, missing);
    }
    return unavailable;
}

/**
One line an operator can act on: the servers a role holds that the gateway
could not offer, and the credential each one needs.
*/
export function unavailableServersMessage(role: string, unavailable: ReadonlyMap<string, readonly string[]>): string {
    const details = Array.from(unavailable, ([server, names]) => `${server} (needs ${names.join(", ")})`).join("; ");
    return `MCP gateway (${role}): unavailable MCP server(s) -- could not resolve the required credential: ${details}. This is a local credential lookup failure, not an upstream authentication check.`;
}

interface ReviewedPolicy {
    role: string;
    policyFile: string;
    policyDigest: string;
    reviewed: Record<string, string[]>;
}

interface GatewayGrantState {
    role: string;
    policyFile: string;
    reviewed: Record<string, string[]>;
    grants: Record<string, string[]>;
    grantSelection?: Record<string, string[]> | undefined;
}

export function computePolicyDigest(
    role: string,
    rawContract: string,
    rawPolicy: string,
    catalogue: Record<string, Record<string, unknown>>,
    secretAvailability: Record<string, boolean>,
    commandCatalogue: string | null,
    runtimeGeneration: string,
    workspace: string
): string {
    return (
        createHash("sha256")
            .update(role)
            .update("\n")
            .update(rawContract)
            .update("\n")
            .update(rawPolicy)
            .update("\n")
            .update(JSON.stringify(catalogue))
            .update("\n")
            .update(JSON.stringify(secretAvailability))
            .update("\n")
            .update(commandCatalogue ?? "")
            // The discovered surface belongs to the installed immutable backend
            // release and workspace, not just the policy that authorizes it.
            .update("\n")
            .update(runtimeGeneration)
            .update("\n")
            .update(workspace)
            .digest("hex")
    );
}

/**
A positive review may be reused only for the same policy identity and when
every required server has a nonempty reviewed inventory. In particular a
degraded discovery result must not become a permanent negative cache.
*/
export function canReuseReviewedPolicy(
    prior: ReviewedPolicy | undefined,
    role: string,
    policyFile: string,
    policyDigest: string,
    requiredServers: readonly string[]
): prior is ReviewedPolicy {
    return (
        prior !== undefined &&
        prior.role === role &&
        prior.policyFile === policyFile &&
        prior.policyDigest === policyDigest &&
        requiredServers.every((server) => (prior.reviewed[server]?.length ?? 0) > 0)
    );
}

/**
Re-reviewing backend discovery must not silently widen an operator's
previous narrowing. An unmodified default follows the current reviewed
surface; an explicit subset retains only grants that remain available.
*/
export function previousGrantSelection(prior: GatewayGrantState | undefined, role: string, policyFile: string): Record<string, string[]> | undefined {
    return prior && prior.role === role && prior.policyFile === policyFile ? explicitGrantSelection(prior) : undefined;
}

/**
The grants a prior review narrowed to, or `undefined` when it followed the
reviewed surface exactly.
*/
function explicitGrantSelection(prior: GatewayGrantState): Record<string, string[]> | undefined {
    if (prior.grantSelection) return prior.grantSelection;
    const isFollowsDefault =
        Object.keys(prior.reviewed).length === Object.keys(prior.grants).length &&
        Object.entries(prior.reviewed).every(([server, tools]) => {
            const granted = new Set(prior.grants[server]);
            return tools.length === granted.size && tools.every((tool) => granted.has(tool));
        });
    return isFollowsDefault ? undefined : prior.grants;
}

export function availableGrantSelection(selection: Record<string, string[]>, reviewed: Record<string, string[]>): Record<string, string[]> {
    return Object.fromEntries(
        Object.entries(selection)
            .map(([server, tools]) => {
                const available = new Set(reviewed[server]);
                return [server, tools.filter((tool) => available.has(tool))] as const;
            })
            .filter(([, tools]) => tools.length > 0)
    );
}
