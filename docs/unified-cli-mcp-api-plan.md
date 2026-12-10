# Unified CLI, MCP and API migration plan

## Goal

Define each first-party runtime operation once with Incur and Zod, then derive CLI help, MCP tools, HTTP/OpenAPI, and the Console client from that definition. Preserve the existing gateway and each operation's authorization and execution lifecycle. Keep third-party MCP servers native.

## Current baseline

The current Runtime registry in `runtime/src/operations/autodev.ts` contains 11 first-party Incur operations: provider listing and routing updates; session diagnostics, recent-session listing, fleet scan, hook denials, and session-investigation comparison; plus recovery diagnostics, delegated-task lookup, verified ChatGPT conversation lookup, and change attribution. This is the initial migration slice, not the full first-party inventory.

Diagnostics now execute through those canonical handlers and the in-process Runtime readers. The former dedicated `/control/diagnostics/*` handlers and standalone diagnostics CLI parser/dispatcher are retired without aliases. The Console's generated `operations-openapi.ts` is derived from Incur's OpenAPI output and supplies typed operation methods and inputs.

The authenticated Control API remains the HTTP gateway. It derives accepted methods from generated OpenAPI and viewer/operator mutation policy from the operation's MCP annotations, after the gateway authenticates the actor. It forwards streamed responses and connects request abort or client disconnect to Incur's cancellation signal. Incur's generic failure response does not carry AutoDev's established temporary-unavailability status, so the adapter maps the two retained lookup-store-unavailable codes to HTTP 503 while preserving their canonical error bodies.

An earlier broad source audit estimated roughly 45 CLI leaf operations, around 60 Control API route shapes, and at least 37 first-party MCP registrations beyond this registry. Treat those as discovery estimates and refresh them as waves migrate. Inventory and focused parity coverage now exercise the initial 11-operation catalog; portable diagnostics/gateway tests run on the new Windows CI lane. Full transport and lifecycle qualification across supported operating systems and real gateway integrations remains open.

## Decisions and guardrails

- Preserve Incur's native CLI, MCP, and HTTP/OpenAPI generation. Avoid a parallel parser, schema registry, or operation router.
- Keep the authenticated Control API as the HTTP gateway. It may enforce actor policy, cancellation, streaming and audit around Incur, but it must not implement an operation a second time.
- Authorize by canonical operation policy and enforce the method Incur generated. A request verb must not redefine an operation's permission.
- Keep workspace, sandbox, lease, telemetry and lifecycle enforcement at their existing owning boundaries. Do not recreate third-party tools such as XACPX.
- Remove old route/tool/CLI paths when their operation moves; add no compatibility aliases.

## Migration waves

- [x] **Initial operations and diagnostics retirement:** define the 11 current operations once in Incur/Zod; remove the diagnostics route handlers and standalone diagnostics parser/dispatcher; move Console reads onto the generated operation paths.
- [x] **Authenticated HTTP adapter:** derive allowed methods from Incur's OpenAPI and viewer/operator mutation policy from canonical MCP annotations; reject unsupported verbs; preserve gateway authentication, audit, status bodies, streaming and request cancellation.
- [x] **Generated Console input contract:** generate `operations-openapi.ts` from Incur's OpenAPI and use its method, path and input types in the Console client.
- [x] **Initial parity coverage:** check CLI/MCP/HTTP inventory equality and focused operation execution/invalid-input parity, including the migrated diagnostics operations.
- [ ] **Broader CLI migration:** migrate remaining first-party CLI leaves, remove their duplicate dispatchers, and classify genuinely local-only commands.
- [ ] **Control API and MCP migration:** move the remaining stateful provider/router, agent, workspace, configuration, goal/conversation, MCP catalog, qualification, playtesting and first-party MCP operations while preserving reconciliation, authorization, admission and lease boundaries. The existing third-party XACPX implementation remains native.
- [ ] **Full inventory and parity:** refresh the broad source audit, then require one-definition inventory, schema, defaults, validation and handler parity across every remaining first-party operation; keep generated OpenAPI/type freshness in CI.
- [ ] **Platform and transport qualification:** qualify Runtime/gateway lifecycle, authenticated ingress, streaming, cancellation, workspaces and execution semantics across supported operating systems, architectures and real integration paths. Windows currently runs the portable diagnostics/gateway tests; that lane is not full platform qualification.

## Acceptance

- One canonical Incur/Zod definition owns each migrated operation's name, description, schemas, defaults, validation and handler.
- Generated CLI help, MCP schemas, HTTP/OpenAPI and Console types agree with the canonical inventory.
- Tests cover valid/invalid inputs and equivalent execution results on every applicable surface, plus authorization and lifecycle behavior.
- CI detects inventory/schema/spec drift and runs the supported transport/platform qualification.
- Superseded first-party handlers and schemas are deleted; third-party MCP implementations remain in place.
