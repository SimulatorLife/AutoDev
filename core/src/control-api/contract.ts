import { z } from "zod";

/**
Control API compatibility handshake shared by the Runtime and Console.

Increment `version` when the Console begins requiring a new Control API
capability or path, or when an existing payload/authorization contract
changes incompatibly. The Console checks this endpoint before serving pages;
per-resource schemas remain the validation boundary for each response.

v7: the episode detail resource adds a strict `visualAssignment` field bound
to the exact frozen visual batch assignment manifest.
v8: run receipts and active-run reads expose frozen assignment-to-session
references so the Console can open an in-progress session without guessing.
v9: episode detail carries the persisted Core-owned player-debrief state and
evidence references under episode schema v8.
v10: Provider reset is confirmation-bound and clears Runtime overrides (role assignments, provider disables, model disables and provider agent limits) to their static-config defaults.
v11: the Providers response carries each provider's reconciliation view --
the desired generation of the provider's routing configuration, the
generation the runtime has observed, and the bounded operation history --
so the provider page can show convergence instead of leaving the operator to
assume that a saved configuration is a served one.
v12: Runtime MCP observations are exposed through their canonical Incur read operation, separate from the MCP declaration catalog. The Console composes live observation onto the declaration.
v13: Applied MCP configuration is exposed through its canonical Incur read operation and reconciled against the declaration through the shared reconciliation contract.
v14: Canonical MCP declaration updates compare revisions, apply the projection and return the resulting reconciliation state.
v15: Canonical hook declarations publish the effective merged event configuration, revision and origin, and keep the applied projection visible through the shared reconciliation contract.
v16: Workspace catalog writes compare revisions and replace one entry's enablement, base branch and role scope under the same compare-and-swap used by other canonical sources.
v17: Permission policy is published from its canonical source with revision, per-role sandbox mode and the applied policy, so the Console can compare declared and effective configuration.
v18: the canonical workspace catalog publishes the shared desired-vs-actual
view like every other canonical source, and one workspace's configuration
write reports it together with the fields it changed -- so the Workspaces
surface says converged, pending or not observed instead of leaving the
operator to infer convergence from a write that reported success.
v19: the skills and prompts collections declare the canonical write paths
they have -- role assignment and source editing for skills, the command's
own source for prompts -- so the Console refuses a response that claims
those collections are read-only. Both collections published `readOnly: true`
from before their write paths existed.
v20: the GitHub page's recent runs are null when the Actions read did not
happen, beside the `stats` that already said so. An empty list there claimed
the workflows had never run, which is a claim about the repository rather
than about the read.
v21: the skills page's unresolved assignments are null when the catalogue was
not read, because the join between the contract's assignments and the
catalogue's names was not performed. An empty list there claimed every
assignment resolves.
v22: the tool catalogue publishes whether the execution contract was read.
The contract's accessor falls back to an empty contract when the read fails,
so an empty contract and a contract nobody read looked the same to every
caller -- and the catalogue's counts and the role exposure of every entry
depend on which one it was.
v23: the prompts catalogue publishes null for its role prompts when the
directory could not be read. The catalogue is two independent reads, and an
empty list for the one that failed claimed the repository holds no role
prompt.
v24: the agents and skills catalogues publish whether the execution
contract was read. Both draw role assignments from it, and the accessor
that reads it falls back to an empty contract when the read fails -- so an
empty contract and a contract nobody read looked the same to every caller.
v25: the agent detail publishes null for its system prompt when the role's
prompt file is there and could not be read. The detail used to publish an
empty string for it, which claimed the prompt was read and held nothing --
and gave the reconciliation a digest of nothing to compare against, an
identity that names no prompt.
v26: the permissions response publishes whether the execution contract was
read. The role matrices are the contract's roles, and an unread contract
falls back to an empty one -- so an empty matrix set, an empty tool-exposure
line and a navigation badge reading 0 were three ways of saying the
contract declares no role, which is not what happened.
v27: the concurrency limit write publishes the shared reconciliation view.
The limit is a mutable resource like every other one the Console writes,
and it was the last one whose write answered with the applied value alone
-- so "the write was accepted" and "the Runtime is enforcing this limit"
were the same claim, and only the second one says what the operator will
actually get.
v28: the concurrency status publishes where the limit in force came from.
The field the Console reads was carrying a different fact -- the config
file's location -- so the branch the Console branches on was unreachable
and every limit the operator had configured was labelled as a default. The
limit's source is now a closed union the Console can render, and the file's
location travels beside it under the name that says what it is.
v29: The canonical provider refresh operation runs the live probe and model listing. Provider health publishes the latest check, and a passing check newer than the last failure counts as recovery.
v30: the live agent counts split each provider's and each model's count by
role (`byProviderRole`, `byModelRole`), so a count can be read as the agents
it is made of rather than as a bare number.
v31: The canonical Runtime status operation publishes bounded `liveSessions` identities attributed by live AgentActivityTracker records, with truncation and unattributed activity reported separately from concurrency counts.
v32: OpenCLI provider settings publish the browser they drive, and the canonical provider-host operation selects between the operator's Chrome and dedicated Chrome for Testing.
v33: the MCP applied read (v3) and MCP write response (v2) publish HTTP
header names only (httpHeaderNames); header values are credentials and
never leave the Runtime.
v34: Provider results publish the quota-axi report separately from router health, preserving the provider package's identities and semantics.
v35: The canonical session-diagnostics operation publishes unified session reports, recent sessions, cross-session fleet scans and hook-denial summaries. It is read-only for viewer and operator roles and supports JSON and text output.
v36: live-session identities publish source-observed provider, model, and
role attribution, with null retained when an activity record did not supply
that dimension. Each dimension selects its newest non-null observation;
equal timestamps resolve to the lexically smallest value.
v37: live-session identities publish the first observed client surface
(`clientSurface`) for each session, with null retained when no originator or
User-Agent surface was observed.
v38: opencli providers run exclusively in dedicated Chrome for Testing;
the obsolete shared-browser toggle (`browser` / `PATCH .../browser`) is removed.
v39: Permissions is repository-owned and GET-only; the canonical
collection advertises readOnly: true and rejects every mutation.
v40: Hooks is repository-owned and GET-only; the hook event write path
is removed and the collection requires readOnly: true.
v41: the Hooks and Permissions collections publish the canonical source's
exact text (`sourceText`) beside the values parsed from it, so the Console
can show the JSONC source with its comments and the rendered view from one
read. The revision names the bytes both views came from.
v42: the MCP catalog (`autodev-control-mcps-v3`) carries the shared MCP
gateway as a required `gateway` object: service label, installed and ready
verdicts, readiness URL, generation, workspace, published role surfaces and
the primary role's reviewed and effective grants. It is read-only. The
ChatGPT tunnel status (`autodev-chatgpt-tunnel-v2`) carries tunnel facts
only, and its mutations are lifecycle and credential operations
(enable, disable, rotate, forget): the `configure` mutation that rewrote
the gateway's published roles and grants is removed, because those are
repository-owned.
v43: the MCP runtime read (v2) publishes the gateway snapshot timestamp and
a nullable bounded in-flight RPC projection, independent of completed calls.
v44: the MCP runtime read (v3) adds nullable gateway-wide native Task pin
counts, separate from RPCs and historical call evidence.
v45: provider model discovery (v2) distinguishes documented declarations
from account observations, including when assigning or enabling a model.
v46: the MCP runtime read (v4) publishes nullable bounded native Task scope
counts (nativeTaskScopes) reconciled with gateway-wide nativeTasks totals,
enabling per-server, tool, role, workspace and session Task presentation.
v47: the published client surface vocabulary adds `chatgpt`, the client AutoDev
publishes its ChatGPT surface for, so a session that surface started carries
the client it was started from instead of reading as an unrecognised one.
v48: The canonical GitHub workflow inventory publishes operator enablement capabilities (`workflowEnablement`, `managedJobEnablement`) and read-only per-repository scheduling policy (`scheduling`) alongside observed Actions state. Canonical operator operations update workflow and managed-job enablement.
v49: The canonical Runtime status operation publishes the telemetry signals Runtime owns, with reasons for signals it cannot observe. A Usage panel does not turn an unobserved aggregate into zero; absent declarations do not count as signals.
v50: The canonical qualification-status operation publishes the last recorded qualification run: one typed evidence record per checked capability, bound to the Runtime generation in which it was observed, with verdicts `passed`, `failed`, `blocked`, `unsupported` and `untested`. Evidence from a replaced generation remains visible as stale rather than current.
v51: Recovery, delegated-task lookup, verified ChatGPT conversation lookup, change attribution and session diagnostics use Incur-generated first-party operations whose CLI, MCP, HTTP routes and schemas come from their canonical definitions.
v52: Runtime lifecycle, concurrency, live activity and telemetry status are exposed through canonical `get-runtime-status`; the Console uses its generated operation path.
v53: The last recorded qualification report is exposed through canonical `get-qualification-status`; the Console uses its generated operation path.
v54: The GitHub workflow catalog and operator-only enablement use canonical `get-github-workflows`, `update-github-workflow-enablement` and `update-github-managed-job-enablement` operations. Workflow and managed-job identities travel in the operation body, and the Console uses generated operation paths.
v55: the strict Core response contract for MCP tool-inventory metadata
bounds native MCP `tools/list` results by configured role, separate from the
canonical grant catalog and observed call telemetry. The Console presents
complete, partial or unavailable inventory coverage in its MCP Tools tab.
v56: Control API contract metadata is exposed through canonical `get-control-api-contract`. The startup compatibility probe uses the authenticated Incur gateway and unwraps its result envelope.
v57: The composite Tools catalog is exposed through canonical `get-tools-catalog`; the Console uses the generated operation client path.
v58: Provider role, named-agent-model and provider enablement writes use canonical `update-provider-routing`; the Console uses the generated operation client path.
v59: Agent, hook and MCP declaration collection reads use canonical `get-agents`, `get-hooks` and `get-mcp-catalog` operations. Operator MCP declaration changes use `update-mcp-server`. The Console uses generated operation client paths, while agent detail/enablement, MCP detail and applied-hook reads retain their own canonical resources.
v60: Operator agent enablement uses canonical `update-agent-enablement`; the Console uses its generated operation path, and revision fencing, serialized persistence, rollback and audit remain in place.
v61: Permission and routing reads use canonical `get-permissions` and `get-routing`; the Console uses their generated operation paths.
v62: Provider, provider-model and provider-version reads use canonical `get-providers`, `get-provider-models` and `get-provider-versions`; the Console uses generated operation paths.
v63: Runtime MCP observation and applied-state reads use canonical `get-mcp-runtime` and `get-mcp-applied` operations. The Console uses generated operation paths and keeps live gateway evidence separate from declared and applied configuration.
v64: provider reset, provider agent limits, model-API host selection, and live
provider checks move to canonical Incur operations. The Console uses the
generated operation paths, the direct mutation routes are removed, and the
Router keeps its serialized persistence, rollback, reconciliation, and live
probe lifecycle behavior.
v65: the orchestrator concurrency update moves from a direct Control API route
to the canonical Incur `update-runtime-concurrency` operation. The Console
uses its generated path and retains operator authorization, revision
compare-and-swap, persisted rollback, enforcement reconciliation, and audit.
v66: MCP tool inventory moves to canonical Incur `get-mcp-tool-inventory`,
which delegates native role-scoped `tools/list` discovery to the installed
gateway. The Console uses generated operation types behind its same-origin
`/api/mcps/{name}/tools` boundary.
v67: Unified free-form `search` operation resolves goals, sessions, tasks,
workspaces, providers, models, roles, MCPs, skills, tools, prompts, and hooks
from free-form input without caller-selected entity-type options.
v68: Read-only `get-workspace-code-graph-status` operation exposes each
workspace's authoritative `code-graph` `graph_status` from the installed shared
MCP gateway without exposing the absolute workspace root.
v69: one Playtesting grant per workspace, read and written through canonical
`list-`, `approve-` and `revoke-workspace-playtesting-grant` operations. A
playtest launch names a source, a persona, a focus and budgets; capabilities
publish the grant in force and the readiness of each launch source, and the
episode detail publishes what was launched.
v70: the Workspaces response carries a separate read-only observed Project
Catalog with physical project identity and exact checkout roots/branches. These
observations remain separate from operator workspace entitlements.
v71: `list-delegated-tasks` lists the newest retained tasks with totals, and a
task lookup that asks for diagnostics also counts the task's hook denials by
policy.
v72: a scoped task's metrics carry the `investigation` counts of the full
session report: files read, searches and code-context calls before the first
edit.
v73: provider model discovery no longer has a `declared` status; every listing
comes from the provider's own account.
*/
export const CONTROL_API_CONTRACT_OPERATION_NAME = "get-control-api-contract";

export const CONTROL_API_CONTRACT = {
    schema: "autodev-control-api-contract-v1",
    version: 73
} as const;

export const controlApiContractResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_CONTRACT.schema),
        version: z.literal(CONTROL_API_CONTRACT.version)
    })
    .readonly();

export type ControlApiContractResponse = z.infer<typeof controlApiContractResponseSchema>;
