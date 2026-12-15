---
name: autodev-router-mcp
description: AutoDev-only. Use when inspecting provider eligibility or changing provider priority, model, or reasoning-effort settings through the internal AutoDev MCP before delegation, including a request to route one XACPX child to a specific provider. Keeps Router changes separate from task creation.
targets: []
---

# AutoDev Router MCP

Use this skill when the orchestrator needs to choose or change the provider, model, or reasoning effort for delegated work.

## Ownership

- `autodev.list-model-providers` reports current Router settings and eligibility for a concrete role.
- `autodev.update-provider-routing` changes the canonical Router policy. Its changes are shared and persist beyond one delegation unless restored.
- XACPX is the only surface for creating and managing delegated work. After inspecting or changing routing settings, create and manage the child through the normal XACPX task tools. The AutoDev MCP has no spawn or child-lifecycle tool.

For architecture and current constraints, see [the routing target](../../../docs/autodev-console-target-state.md#role-oriented-execution-and-provider-routing) and [the XACPX delegation contract](../../../docs/xacpx-subagent-delegation.md).

## Choose a provider

1. List providers for the concrete child role, such as `worker` or `explorer`. Check global and Subagent enablement, eligibility and its reason, priority, assigned/effective model and effort, discovery, and capacity.
2. If the request asks for a preference, raise the requested provider's Subagent priority. This makes it preferred; normal Router fallback remains available. Do not disable competing routes for a preference.
3. For a requested model or effort, use the matching scope and, for a role-specific model, the named `agentRole`. Use a discovered and eligible model; do not bypass Router eligibility or capacity.
4. Review the inventory returned by the update. Then submit the delegation through XACPX.

## Route exactly one child

An exact-provider route requires temporary changes to shared Subagent priorities. Use it only when the requested provider is eligible and the routing window can be isolated.

1. Confirm no other child allocation is running and that none can start from the first routing change until restoration, including nested delegations. If you cannot guarantee this, leave competitors enabled, prefer the requested provider, and report that fallback remains possible.
2. Record the target provider's and every competing provider's configured Subagent priority. Do not change the Orchestrator tier or globally disable providers.
3. Set every competing Subagent priority to `disabled`. Set the target to priority `1` only if needed to make its Subagent route eligible or preferred. Inspect the returned inventory to confirm the target is the only eligible route.
4. Submit the task through XACPX and wait for its terminal result before restoring the temporary routing. Keep the window free of all other child allocations. If XACPX leaves the task awaiting approval before allocation, do not hold shared settings open unless the window can remain isolated; otherwise restore them and re-establish the route after approval if possible.
5. Restore every temporary priority change. Restore the previous configured value, including `disabled`; if the provider had no configured priority, set `auto`. Verify the resulting inventory.

Restore temporary settings if the delegation fails before it starts. If work has started, keep the isolated window until it reaches a terminal result. Preserve any settings the user explicitly asked to change permanently; restore only changes made to route this one task.
