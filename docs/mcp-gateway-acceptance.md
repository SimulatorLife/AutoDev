# Shared MCP gateway — per-client acceptance matrix

The target state is [AutoDev — Unified Target State](autodev-console-target-state.md#mandatory-shared-mcp-gateway):
every AutoDev-managed MCP access goes through one provider-agnostic Supergateway
service, and an individual registration never names a backend.

This file is the operational evidence for that target, one row per client. A row
states what the source implements, what the installed machine actually carries,
and what has been exercised live — the three are different claims and a row
never stands in for another.

**Verdicts**

- **implemented** — the source does it; a test pins it.
- **installed** — the machine's own configuration carries it, read back from the
  file the client reads.
- **live-verified** — a real client issued a real MCP call and the gateway
  served it, with correlated gateway evidence.
- **unsupported** — the host has no supported native mechanism; the capability
  is recorded as a gap rather than emulated.
- **outstanding** — not yet done.

Source-level implementation is never an operational verification. A row moves to
live-verified only with the call evidence named in the note.

## How a client reaches a backend

Every managed client launches one adapter:

```text
client registration  ->  hooks/run-autodev-mcp.sh <server>  ->  runtime/src/mcp/gateway-client.ts
                     ->  http://127.0.0.1:<mcpPort>/local/<role>/<server>/mcp
                     ->  shared backend pool  ->  the server's backend
```

The adapter admits the client's launch directory as the workspace, signs a
session grant for the client's role, and attaches that grant to every call. The
gateway provisions the backend confined to the granted workspace and refuses a
call whose grant is missing, forged, expired or for another role.

The canonical declaration `.rulesync/mcp.jsonc` states this twice, on purpose:

- `mcpServers` — the registrations clients project. Every entry is the
  gateway-facing adapter; none names a backend URL or a process.
- `gatewayBackends` — the remote backends the gateway itself owns, with the
  credential references it resolves in its own environment. RuleSync ignores
  this section, so no client configuration can inherit a backend address or a
  credential reference.

## Matrix

| Client | Registration the client reads | Mechanism | implemented | installed | live-verified | unsupported / outstanding |
|---|---|---|---|---|---|---|
| Codex CLI | `$CODEX_HOME/config.toml` → `[mcp_servers.*]` | gateway adapter | yes | yes | outstanding | remote documentation servers have not been called through the gateway on this machine yet |
| Codex desktop app | same `config.toml`, plus the bundled plugin's own `.mcp.json` | gateway adapter | yes | yes | outstanding | `codex_app` is a Codex-owned bundled plugin whose cache Codex rewrites; it is not an AutoDev backend and is outside the gateway's ownership |
| Claude Code | `~/.claude.json` → `mcpServers` | gateway adapter | yes | yes | outstanding | — |
| Claude desktop app | reads `~/.claude.json` | gateway adapter | yes | outstanding | outstanding | the desktop shell's own configuration read is not established in this repository; enrollment is not inferred from the CLI |
| GitHub Copilot CLI | `~/.copilot/mcp-config.json` → `mcpServers` | gateway adapter | yes | yes | outstanding | — |
| GitHub Copilot app | VS Code extension configuration | none | no | no | no | unsupported: AutoDev writes no IDE MCP projection, so the extension is not enrolled |
| Antigravity CLI | `~/.gemini/config/mcp_config.json` → `mcpServers` | gateway adapter | yes | yes | outstanding | — |
| Antigravity desktop app | Antigravity application settings | none | no | no | no | unsupported: no native MCP registration surface is written for the desktop shell |
| MiniMax Code desktop and `mcode` CLI | `~/.minimax/mcp.json` → `mcpServers` | gateway adapter | yes | yes | outstanding | a same-named operator server that is not a gateway entry is reported as a conflict and left unchanged |
| Runtime-managed ACP sessions (Claude, Codex, MiniMax, Copilot, Antigravity) | native ACP `mcpServers` on `session/new` | gateway client under the session's own grant | yes | yes | outstanding | — |
| Runtime-managed browser tester (Codex) | the base configuration's registration, enabled by the role | gateway client under the session's own grant | yes | outstanding | outstanding | the gateway provisions a browser backend per session, so one session never inherits another's browser state |
| ChatGPT desktop app and chatgpt.com | no client configuration; the MCP app points at the role surface | authenticated gateway ingress | yes | optional tunnel only | outstanding | the tunnel is optional: local clients never require it |
| IDE hosts (VS Code, JetBrains, Cursor, Zed, Windsurf) | none | none | no | no | no | unsupported: no IDE MCP registration is produced, and a shared CLI projection is not treated as enrollment |

## What the gateway owns

- Backend processes for the workspace servers it confines, their remote
  connections, and their credentials. A remote backend is shared by the role
  that publishes it and has no workspace of its own.
- The session grant, the workspace admission and the per-tool ceiling. A
  static registration confers no execution authority: a call without a grant
  for the server's role is refused before it reaches a backend.
- The credential references. `CONTEXT7_API_KEY` and
  `GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY` are resolved in the gateway's own
  environment and are no longer injected into a model process.
- The backend set. A write to the canonical declaration through the Control
  API changes the gateway's backend and reconciles the running service, so a
  change an operator makes is the change the gateway serves.

## Deliberate exceptions

- **Playtesting (`playtest`)** is a run-scoped server, not a workspace server.
  It serves exactly one Runtime-launched run under that run's own isolated
  `CODEX_HOME` and is never a gateway surface. It reaches no client's global
  registration.
- **`codex_app`** is a Codex-owned bundled plugin. AutoDev asserts its
  enablement in the plugin cache and never in the role contract.
- **A client's own configuration** — accounts, credentials, history, extensions
  and unrelated MCP servers — is preserved. The installer reports a conflict
  instead of overwriting it.

## Open work

- Exercise each enrolled client against the installed gateway and record the
  call evidence that promotes a row to live-verified.
- Prove the denial paths on a live gateway: a missing grant, another role's
  grant, a workspace outside the admitted directory, and a revoked grant.
- Prove that a gateway outage cannot reach a backend directly.
- Enroll the desktop shells whose native configuration surface is still
  unknown, or record them as unsupported once their surface is established.
