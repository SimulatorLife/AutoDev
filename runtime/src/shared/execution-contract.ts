import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { compareStrings } from "./sorting.ts";

export interface RoleSkillsPolicy {
    readonly includeInstructions?: boolean;
    readonly bundledEnabled?: boolean;
}

export interface RoleReasoningPolicy {
    readonly effort?: string;
    readonly summary?: string;
}

export interface RoleContract {
    mcp: string[];
    readOnly?: boolean;
    shell?: boolean;
    hooks?: boolean;
    mcpTools?: Record<string, string[]>;
    mcpApprovalMode?: Record<string, string>;
    mcpEnvVars?: Record<string, string[]>;
    skillsPolicy?: RoleSkillsPolicy;
    reasoning?: RoleReasoningPolicy;
    webResearch?: {
        search?: boolean;
        fetch?: boolean;
        optionalMcp?: string[];
    };
    [key: string]: unknown;
}
/**
How a provider's transport reaches the role-scoped MCP surfaces.

`gateway`: the transport's MCP client reaches AutoDev's shared gateway, so
every role the gateway publishes is deliverable to it.
`local`: the transport runs the role's MCP servers itself, as the ACP
providers do with one role-scoped stdio server per contracted MCP server.
`site-native`: the transport reaches a role's tools through the site's own
connected integration only, so it can serve roles whose tools the site
itself provides and no others.
`none`: the transport reaches no MCP surface at all.
*/
export type ProviderMcpIngress = "gateway" | "local" | "site-native" | "none";

/**
MCP servers the site itself delivers through its own connected
integration. A `site-native` transport can serve only the roles whose MCP
surface is made entirely of these.
*/
export const SITE_NATIVE_MCP_SERVERS: readonly string[] = Object.freeze(["github"]);

export interface ProviderContract {
    /**
  `xacpx`: the provider delegates exclusively through the canonical `xacpx`
  MCP interface over the shared Supergateway.
  `none`: the provider cannot serve the orchestrator tier, because its
  transport cannot reach the delegation surface.
  */
    delegation: "xacpx" | "none";
    permissionMode: string;
    /**
  How this provider's transport reaches the role-scoped MCP surfaces.
  */
    mcpIngress?: ProviderMcpIngress;
    /**
  Whether this provider's transport can run a specialized executor turn: a
  role the Runtime executes on its own, with its own reserved capacity, its
  own isolated home, and no orchestrator in the loop.

  A specialized turn is not an ordinary delegation. The Runtime launches the
  provider's own executable for it, so only a transport whose executable the
  Runtime can launch this way qualifies. Declaring the capability here keeps
  that requirement in the contract instead of in the name of a provider that
  some caller happens to prefer.
  */
    specializedExecutor?: boolean;
    [key: string]: unknown;
}

/**
A role's entry in one workspace's section of the contract.

Only the skill list is per-workspace: the MCP servers, the read-only flag,
and everything else a role carries stay global, so a workspace adds a skill
to a role without restating the role.
*/
export interface WorkspaceRoleContract {
    skills?: string[];
    [key: string]: unknown;
}

/**
One workspace's section of the contract.
*/
export interface WorkspaceContract {
    roles?: Record<string, WorkspaceRoleContract>;
    [key: string]: unknown;
}

export interface ExecutionContract {
    roles: Record<string, RoleContract>;
    providers: Record<string, ProviderContract>;
    /**
  The per-workspace skill assignments.
  
  A skill installed inside a repository belongs to that repository's
  workspace alone, so its assignment lives here rather than in the global
  roles: the global list would claim it for workspaces it does not belong
  to.
  */
    workspaces?: Record<string, WorkspaceContract>;
    [key: string]: unknown;
}

/**
The workspace id grammar the contract and the workspace catalogue share: a
canonical `owner/repository` key.
*/
const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;

/**
The Runtime's single read of the canonical execution contract.

The contract is configuration, not code: a process that imports this module
must not require the document to exist, because the Runtime's ingress serves
the control plane for worker generations and has to boot whether or not a
contract has been rendered yet. The document is therefore read on demand and
cached, and a read that fails leaves the caller with an empty contract rather
than a crash.
*/
const contractRead: { contract: ExecutionContract | null; observed: boolean } = {
    contract: null,
    observed: false
};

/**
Whether the execution contract was observed by the last read.

True when a contract was read and parsed, and false when the read failed and
the accessor fell back to an empty contract. A contract set for a test is
observed: the caller was given the document, so nothing was left unread.
*/
export function isExecutionContractObserved(): boolean {
    return contractRead.observed;
}

/**
The execution-contract file a read resolves to now, or `null` when none
exists.

Exposed because a mutation has to write the file it read. Reading the contract
through a cached accessor and writing through a separately-computed path is how
a change lands in one file while the process keeps serving another, and the
mutation would report success for an edit nothing reads.

Resolution is repeated rather than remembered, so the path is the one this
call would use now -- including after a reload invalidated the document.
*/
export function executionContractFile(): string | null {
    const codexHome = process.env.CODEX_HOME ?? `${process.env.HOME ?? process.cwd()}/.codex`;
    // The contract lives with the Runtime's configuration, not with the module:
    // the installed tree at `CODEX_HOME/src` sits one level shallower than the
    // source checkout, so a path relative to this file would miss the installed
    // copy.
    const defaultContract = path.join(resolveRuntimeSourceRoot(import.meta.dirname), "config", "execution-contract.json");
    return (
        [process.env.CODEX_EXECUTION_CONTRACT_FILE, defaultContract, `${codexHome}/config/execution-contract.json`].find(
            (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0 && existsSync(candidate)
        ) ?? null
    );
}

/**
The contract the Runtime serves.

An empty contract is not the same claim as a contract that could not be read:
the first says the contract declares no roles and no providers, the second says
nobody read it. A count over the contract's roles is over a scope that was
only partly read when the read failed -- the number is exactly right for the
roles that were read and merely incomplete for the ones that were not -- so a
caller that counts them has to be able to tell the two apart.
*/
export function getDefaultExecutionContract(): ExecutionContract {
    if (contractRead.contract) {
        contractRead.observed = true;
        return contractRead.contract;
    }
    const file = executionContractFile();
    if (file) {
        try {
            const contract = JSON.parse(readFileSync(file, "utf8")) as ExecutionContract;
            contractRead.contract = contract;
            contractRead.observed = true;
            return contract;
        } catch {
            /*
      fallthrough to empty
      */
        }
    }
    contractRead.observed = false;
    return { roles: {}, providers: {} };
}

export function setExecutionContractForTests(contract: ExecutionContract | null): void {
    contractRead.contract = contract;
    // A contract handed to the runtime was observed; a null contract drops the
    // cache so the next read goes to the file, which has not been read yet.
    contractRead.observed = contract !== null;
}

/**
Drop the cached contract so the next read comes from disk.

Called after a successful write and nowhere else. A cache that outlives its
own mutation is the difference between an assignment that takes effect and one
that appears to have succeeded and then quietly does nothing.
*/
export function reloadExecutionContract(): void {
    contractRead.contract = null;
    contractRead.observed = false;
}

export interface ProviderCapabilities {
    subagentSpawn: boolean;
    /**
  How this provider's transport reaches the role-scoped MCP surfaces.
  */
    mcpIngress: ProviderMcpIngress;
    /**
  Whether this provider's transport can run a specialized executor turn.
  */
    specializedExecutor: boolean;
}

/**
What a provider's transport can do, according to the canonical contract.

The canonical execution contract is the single source of truth for whether a
provider can orchestrate children through the shared XACPX MCP gateway, for
how its transport reaches the role-scoped MCP surfaces at all, and for
whether it can run a specialized executor turn.
*/
export function providerCapabilities(provider: string, executionContract: ExecutionContract = getDefaultExecutionContract()): ProviderCapabilities {
    const contract = executionContract.providers?.[provider];
    const delegation = contract?.delegation;
    const mcpIngress = contract?.mcpIngress ?? "local";
    return {
        subagentSpawn: delegation === "xacpx",
        mcpIngress,
        specializedExecutor: contract?.specializedExecutor === true
    };
}

/**
Whether a provider's transport can deliver a role's MCP surface.

A `gateway` or `local` transport reaches every role's MCP surface. A
`site-native` transport reaches only the roles whose tools the site itself
provides. A transport with no ingress reaches no role that needs tools.
*/
export function doesProviderDeliverRoleMcp(
    provider: string,
    roleMcpServers: readonly string[],
    executionContract: ExecutionContract = getDefaultExecutionContract()
): boolean {
    const ingress = providerCapabilities(provider, executionContract).mcpIngress;
    if (ingress === "gateway" || ingress === "local") return true;
    if (ingress === "site-native") {
        return roleMcpServers.every((server) => SITE_NATIVE_MCP_SERVERS.includes(server));
    }
    return false;
}

function normalizedRoleKey(role: unknown): string | null {
    if (typeof role !== "string") return null;
    const trimmed = role.trim().toLowerCase();
    return trimmed.length > 0 ? trimmed : null;
}

/**
The bounded grammar a role name has to answer to when it is carried as an
attribute rather than as a declared role.

A role reaches this layer from a caller, not from the contract, so it is
untrusted: it is bounded to a plain identifier, and a label that names no
actor at all collapses to `null` instead of being carried onward. The
contract's own role vocabulary is the same vocabulary, so the rule lives here
rather than in each consumer that has to bound a role before using it.
*/
const AGENT_ROLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const NON_ROLE_LABELS = new Set(["unknown", "unattributed", "unattributed-subagent"]);

/**
Validate a bounded agent role before it becomes an attribute or an identity.
*/
export function safeAutoDevelopmentAgentRole(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const role = value.trim();
    if (!role || !AGENT_ROLE_PATTERN.test(role) || NON_ROLE_LABELS.has(role.toLowerCase())) {
        return null;
    }
    return role;
}

/**
The skill names a contract entry lists, without anything that is not a name.
*/
export function skillNames(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0) : [];
}

/**
The skills one role gains in one workspace of a contract.

A workspace that declares nothing for the role grants it nothing, and the
global list stands unchanged.
*/
export function contractRoleSkills(contract: ExecutionContract, role: string, workspace: string | null | undefined): string[] {
    if (!workspace) return [];
    return skillNames(contract.workspaces?.[workspace]?.roles?.[role]?.skills);
}

/**
Look up a declared role contract, or return `null` when `role` is missing or
undeclared. Never falls back to a writable default role.
*/
export function findRoleContract(role: unknown, workspace?: string | null): RoleContract | null {
    const key = normalizedRoleKey(role);
    if (!key) return null;
    const contract = getDefaultExecutionContract();
    if (!Object.hasOwn(contract.roles, key)) return null;
    const global = contract.roles[key]!;
    if (workspace === undefined || workspace === null) return global;
    const workspaceSkills = contractRoleSkills(contract, key, workspace);
    if (workspaceSkills.length === 0) return global;
    const skills = [...new Set([...skillNames(global.skills), ...workspaceSkills])].sort(compareStrings);
    return { ...global, skills };
}

/**
The canonical role contract, projected for one workspace.

Fails closed when `role` is empty or undeclared rather than falling back to
the writable `default` role. A workspace adds skills to a role and never
widens MCP, shell, or write authority.
*/
export function roleContract(role: unknown, workspace?: string | null): RoleContract {
    const contract = findRoleContract(role, workspace);
    if (!contract) {
        throw new Error(`Unknown AutoDev agent role: ${String(role ?? "")}`);
    }
    return contract;
}

/**
The workspace id a workspace key names, or null when it names none.

A workspace key is the router's identity for a turn's workspace. It is an
`owner/repository` id when the client named the repository and a path label
otherwise, so only the first kind can select a workspace in the contract: a
label is not a workspace id, and treating one as an id would attach a turn
to a workspace nobody configured.
*/
export function workspaceIdFromKey(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const key = value.trim();
    return WORKSPACE_ID_PATTERN.test(key) ? key : null;
}

export function providerContract(provider: string): ProviderContract {
    return (
        getDefaultExecutionContract().providers[provider] ?? {
            delegation: "none",
            permissionMode: "unknown"
        }
    );
}

/**
Whether the contract marks this role as read-only (`readOnly: true`).

Fails closed: empty, missing, or undeclared role identifiers are treated as
read-only so unknown roles never inherit write authority.
*/
export function isReadOnlyRole(role: string | null | undefined): boolean {
    const contract = findRoleContract(role);
    if (!contract) return true;
    return contract.readOnly === true;
}

/**
Whether `role` names an explicit role declared in `config/execution-contract.json`.
*/
export function hasRoleContract(role: unknown): role is string {
    const key = normalizedRoleKey(role);
    if (key === null) return false;
    return Object.hasOwn(getDefaultExecutionContract().roles, key);
}

/**
Sorted canonical role names declared in `config/execution-contract.json`.
*/
export function declaredRoleNames(): string[] {
    return Object.keys(getDefaultExecutionContract().roles).sort(compareStrings);
}

/**
Canonical child roles, excluding all orchestrator declarations.
*/
export function declaredDelegatedRoleNames(): string[] {
    return declaredRoleNames().filter((role) => role !== "orchestrator" && roleContract(role).kind !== "orchestrator");
}

const ROLE_EXPOSURE_COLLATOR = new Intl.Collator();

/**
Return sorted MCP or skill names paired with the contracted roles exposed to them.
*/
export function configuredRoleExposure(field: "mcp" | "skills"): Array<{ name: string; roles: string[] }> {
    const exposure = new Map<string, Set<string>>();
    const roles = getDefaultExecutionContract().roles ?? {};
    for (const [role, raw] of Object.entries(roles)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const values = (raw as Record<string, unknown>)[field];
        if (!Array.isArray(values)) continue;
        for (const value of values) {
            if (typeof value !== "string" || value.trim().length === 0) continue;
            const name = value.trim();
            const exposedRoles = exposure.get(name) ?? new Set<string>();
            exposedRoles.add(role);
            exposure.set(name, exposedRoles);
        }
    }
    return Array.from(exposure, ([name, exposedRoles]) => ({
        name,
        roles: Array.from(exposedRoles).sort(compareStrings)
    })).sort((left, right) => ROLE_EXPOSURE_COLLATOR.compare(left.name, right.name));
}
