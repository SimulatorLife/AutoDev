---
name: autodev-router-mcp
description: Inspect child provider eligibility through the authorized XACPX coordinator. Only in the AutoDev repository may its orchestrator inspect or change global Router settings through the internal AutoDev MCP. Keeps settings changes separate from delegation.
targets: []
---

# AutoDev Router MCP

Use this skill when the orchestrator needs to choose or change the provider, model, or reasoning effort for delegated work.

## Ownership

- `xacpx.provider_eligibility` reads the current canonical allocation verdict and immediate capacity for a concrete child role in any authorized orchestrator workspace. It does not create a task, reserve a slot, or change settings. The selected candidate is advisory; the actual delegation revalidates admission.
- In the exact AutoDev repository, `autodev.list-model-providers` additionally reports global Router settings and eligibility. Do not call the internal AutoDev namespace from another project.
- `autodev.update-provider-routing` changes the canonical Router policy. Its changes are shared and persist beyond one delegation unless restored.
- `autodev.update-provider-limits` changes how many agents a provider may run at once, per session (`perSession`) and across all sessions (`acrossSessions`). `null` means Unlimited, and an omitted limit keeps its value. Changes are shared and persist in the same way.
- XACPX is the only surface for creating and managing delegated work. After inspecting or changing routing settings, create and manage the child through the normal XACPX task tools. The AutoDev MCP has no spawn or child-lifecycle tool.

For architecture and current constraints, see [the routing target](../../../docs/autodev-console-target-state.md#role-oriented-execution-and-provider-routing) and [the XACPX delegation contract](../../../docs/xacpx-subagent-delegation.md).

## Choose a provider

Call `xacpx.provider_eligibility` for the concrete child role, such as `worker` or `explorer`. Check selected, available and excluded candidates, typed reasons, and immediate capacity. If the tool is absent from the approved role inventory, report that limitation rather than substituting a settings API.

## Route exactly one child

Use the native XACPX `delegate_request` or each `delegate_batch` entry with `routingConstraint: { provider: "<provider-id>", model: "<model-id>" }`. Omit `model` for provider-only selection. A provider-only request may select another eligible model within that provider; an exact pair must never fall through to another provider or model. Router still owns role, quota, readiness, model enablement and capacity admission. The advisory eligibility read does not reserve a route.

Discover the current tool schema first. If it lacks `routingConstraint`, report that exact routing is unavailable in that installed interface. Never simulate a request-scoped constraint by temporarily changing global priorities or disabling competitors. If an admitted request fails, observe its actual terminal result and do not replay ambiguous delivery.

## Shared settings changes

Only the AutoDev repository's authorized orchestrator may change shared Router policy, and only when the user explicitly requests that lasting settings change. Raising a Subagent priority is a shared preference, not a guarantee for one child. Use the matching scope and named `agentRole` for role-specific model/effort changes. Review the returned inventory. Read a provider's current limits from `capacity.limits` in `autodev.list-model-providers` before changing them, and change only the limit the user named. A full provider is not by itself a reason to raise its limit. Do not bypass policy, quotas or capacity.
