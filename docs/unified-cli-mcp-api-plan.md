# Unified CLI, MCP and API migration plan

## Goal

Define each first-party runtime operation once with Incur and Zod, then derive CLI help, MCP tools, HTTP/OpenAPI, and the Console client from that definition. Preserve the existing gateway and each operation's authorization and execution lifecycle. Keep third-party MCP servers native.

## Current baseline

The current Runtime registry in `runtime/src/operations/autodev.ts` contains 19 first-party Incur operations: the initial Router, provider and diagnostics set; list/admit/revoke external workspace admissions; verified ChatGPT conversation alias listing and verification; and workspace catalog read/update. This remains an initial migration slice, not the full first-party inventory.

Diagnostics now execute through those canonical handlers and the in-process Runtime readers. The former `/control/diagnostics/*` handlers and standalone diagnostics CLI parser/dispatcher are retired without aliases. The standalone `router-status` entry point is retired; `get-router-status` is the canonical Router status operation. The Console's generated `operations-openapi.ts` is derived from Incur's OpenAPI output and supplies typed operation methods and inputs.

The authenticated Control API remains the HTTP gateway. It derives accepted methods from generated OpenAPI and viewer/operator mutation policy from the operation's MCP annotations, after the gateway authenticates the actor. It forwards streamed responses and connects request abort or client disconnect to Incur's cancellation signal. External workspace admissions retain the 32 KiB mutation-body cap, established domain-error HTTP statuses, authenticated actor attribution, audit action/resource and grant redaction. Incur's generic failure response also requires status remapping for retained lookup-store-unavailable codes; response error bodies remain canonical.

A current source inventory still estimates roughly 45 CLI leaf operations, around 60 Control API route shapes, and at least 34 first-party MCP registrations beyond this registry; refresh the counts as waves migrate. It identified 13 workspace/goal MCP tools, 23 Playtesting tools, dynamic Commands MCP tasks, and several large Control API families. The Commands server must retain its MCP Tasks lifecycle, sandbox, leases and cancellation while its Incur integration is qualified. The `filesystem` server remains the canonical third-party MCP implementation. Inventory and focused parity coverage exercise the 19-operation catalog. macOS runs the full supported suite; Linux runs Incur parity tests plus the fixture-backed Streamable HTTP case from the pinned Supergateway integration. A latest Node 26 lane covers macOS and Linux. Windows retains an extra portable operation-test lane but is not listed as a supported platform. Full transport and lifecycle qualification across supported platforms and real gateway integrations remains open.

## Decisions and guardrails

- Preserve Incur's native CLI, MCP, and HTTP/OpenAPI generation. Avoid a parallel parser, schema registry, or operation router.
- Keep the authenticated Control API as the HTTP gateway. It may enforce actor policy, cancellation, streaming and audit around Incur, but it must not implement an operation a second time.
- Authorize by canonical operation policy and enforce the method Incur generated. A request verb must not redefine an operation's permission.
- Keep workspace, sandbox, lease, telemetry and lifecycle enforcement at their existing owning boundaries. Do not recreate third-party tools such as XACPX.
- Remove old route/tool/CLI paths when their operation moves; add no compatibility aliases.

## Migration waves

- [x] **Initial operations and diagnostics retirement:** define the first 12 operations once in Incur/Zod; remove the diagnostics route handlers and standalone diagnostics parser/dispatcher; move Console reads onto the generated operation paths.
- [x] **Authenticated HTTP adapter:** derive allowed methods from Incur's OpenAPI and viewer/operator mutation policy from canonical MCP annotations; reject unsupported verbs; preserve gateway authentication, audit, status bodies, streaming and request cancellation.
- [x] **Generated Console input contract:** generate `operations-openapi.ts` from Incur's OpenAPI and use its method, path and input types in the Console client.
- [x] **Initial parity coverage:** check CLI/MCP/HTTP inventory equality and focused operation execution/invalid-input parity, including the migrated diagnostics and external workspace admission operations.
- [x] **External workspace admissions:** replace the direct route and gateway parser with three Incur operations, preserve operator authorization, actor attribution, revision fencing, body limits, audit identity, and grant redaction, and move Console calls to generated paths.
- [x] **Conversation identity diagnostics:** define alias listing and verification once in Incur, remove the duplicate gateway parser and Control API route/schemas, keep the same-origin Console boundary, and preserve single-use challenges plus explicit-tab submission and unbinding.
- [ ] **Broader CLI migration:** migrate remaining first-party CLI leaves, remove their duplicate dispatchers, and classify genuinely local-only commands.
- [ ] **Workspace and goal operations:** migrate workspace and goal CLI/MCP/API contracts together, preserving workspace authorization, coordinator admission, goal ownership, conversation identity and the MCP Apps bridge's transport-specific behavior.
- [ ] **Playtesting operations:** migrate its 23 MCP tools and matching API route families while preserving role policy, sandboxing, leases, persistence, review approval and cancellation.
- [x] **Global workspace catalog:** move canonical workspace catalog read and revision-fenced configuration updates into Incur operations, retire the duplicate Control API routes, preserve operator authorization, audit and workspace scoping, and derive Console types from generated OpenAPI.
- [ ] **Catalog and configuration operations:** continue with agents, MCP/tools, skills/hooks/permissions/prompts, GitHub and qualification. Preserve reconciliation and actor/workspace boundaries. Keep the third-party filesystem server native; qualify the Commands MCP task protocol without removing its lifecycle.
- [ ] **Full inventory and parity:** refresh the broad source audit, then require one-definition inventory, schema, defaults, validation and handler parity across every remaining first-party operation; keep generated OpenAPI/type freshness in CI.
- [ ] **Platform and transport qualification:** qualify Runtime/gateway lifecycle, authenticated ingress, streaming, cancellation, workspaces and execution semantics across supported operating systems, architectures and real integration paths. Windows retains an extra portable operation-test lane but is not listed as a supported platform; that lane is not full platform qualification.

## Acceptance

- One canonical Incur/Zod definition owns each migrated operation's name, description, schemas, defaults, validation and handler.
- Generated CLI help, MCP schemas, HTTP/OpenAPI and Console types agree with the canonical inventory.
- Tests cover valid/invalid inputs and equivalent execution results on every applicable surface, plus authorization and lifecycle behavior.
- CI detects inventory/schema/spec drift and runs the supported transport/platform qualification.
- Superseded first-party handlers and schemas are deleted; third-party MCP implementations remain in place.
