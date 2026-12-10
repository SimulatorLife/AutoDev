# Unified CLI, MCP and API migration plan

## Goal

Define each first-party runtime operation once with Incur and Zod, then derive CLI help, MCP tools, HTTP/OpenAPI, and the Console client from that definition. Preserve the existing gateway and each operation's authorization and execution lifecycle. Keep third-party MCP servers native.

## Current baseline

The current runtime/src/operations/autodev.ts defines seven Incur operations. A read-only source audit found that the wider Runtime still has roughly 45 CLI leaf operations, around 60 Control API route shapes, and at least 37 first-party MCP registrations outside that registry. Session diagnostics, recent sessions, fleet scan, and hook-denial behavior now execute through the canonical Incur handlers and an in-process diagnostics reader; their former dedicated Control API routes were removed. The Console uses generated OpenAPI types for these diagnostics reads, and CI checks that the generated type file is current. The authenticated gateway still needs qualification against canonical method and authorization policy, and long-lived Incur lifecycle state remains to be verified.

These counts are discovery estimates; the operation inventory tests must become authoritative before cutover.

## Decisions and guardrails

- Preserve Incur's native CLI, MCP, and HTTP/OpenAPI generation. Avoid a parallel parser, schema registry, or operation router.
- Keep the authenticated Control API as the HTTP gateway. It may enforce actor policy, cancellation, streaming and audit around Incur, but it must not implement an operation a second time.
- Authorize by canonical operation policy and enforce the method Incur generated. A request verb must not redefine an operation's permission.
- Keep workspace, sandbox, lease, telemetry and lifecycle enforcement at their existing owning boundaries. Do not recreate third-party tools such as XACPX.
- Remove old route/tool/CLI paths when their operation moves; add no compatibility aliases.

## Migration waves

- [ ] **Gateway qualification:** derive method and read/write policy from the Incur definition; reject mismatched HTTP verbs; preserve status/error envelopes, authenticated actor identity, cancellation and response streaming; make long-lived Incur state and workspace scope valid across requests.
- [ ] **Generated Console client:** consume generated OpenAPI types through openapi-fetch, retain the shared Control API credential, deadline, retry and cancellation policy, and enforce generated-file freshness in CI.
- [ ] **Diagnostics:** move diagnostic behavior behind the canonical Incur handlers instead of loopback Control API reads; migrate Console callers; remove duplicate diagnostics routes/parsers and their schemas.
- [ ] **Stateful Control API families:** migrate provider/router, agent, workspace, configuration, goal/conversation, MCP catalog and qualification operations with their existing authorization and reconciliation semantics.
- [ ] **Playtesting and first-party MCP:** move first-party playtesting/workspace-control operations into the registry while retaining third-party MCP implementations and specialized admission/lease boundaries.
- [ ] **CLI cleanup and inventory:** replace superseded first-party dispatchers with Incur commands, remove duplicate route/tool registrations, and classify truly local-only commands explicitly.
- [ ] **Parity and platform gates:** compare operation inventory, input/output schemas, defaults, validation and handler effects across CLI/MCP/HTTP; run generated-spec checks and relevant integration qualification on every supported CI platform.

## Acceptance

- One canonical Incur/Zod definition owns each migrated operation's name, description, schemas, defaults, validation and handler.
- Generated CLI help, MCP schemas, HTTP/OpenAPI and Console types agree with the canonical inventory.
- Tests cover valid/invalid inputs and equivalent execution results on every applicable surface, plus authorization and lifecycle behavior.
- CI detects inventory/schema/spec drift and runs the supported transport/platform qualification.
- Superseded first-party handlers and schemas are deleted; third-party MCP implementations remain in place.
