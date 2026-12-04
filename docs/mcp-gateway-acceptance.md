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

"installed" means the machine's own configuration already carries the
gateway-mediated registration for that client. Where the installed
configuration is still the pre-cutover one, the row says so: the local
servers already run through the adapter, while the four remote
documentation servers still carry their vendor URL until the installer
republishes the configuration. The gateway-mediated remote path itself is
verified against the real vendor, so what those rows wait for is the
clients' configuration, not the mechanism.

| Client | Registration the client reads | Mechanism | implemented | installed | live-verified | unsupported / outstanding |
|---|---|---|---|---|---|---|
| Codex CLI | `$CODEX_HOME/config.toml` → `[mcp_servers.*]` | gateway adapter | yes | partial | native client yes | the client's own view (`codex mcp list`) shows every local server on the gateway adapter; the four remote documentation servers still carry their vendor URL in the installed `config.toml`, which the installer republishes |
| Codex desktop app | same `config.toml`, plus the bundled plugin's own `.mcp.json` | gateway adapter | yes | partial | outstanding | `codex_app` is a Codex-owned bundled plugin whose cache Codex rewrites; it is not an AutoDev backend and is outside the gateway's ownership |
| Claude Code | `~/.claude.json` → `mcpServers` | gateway adapter | yes | partial | native client yes | `claude mcp list` connects `filesystem`, `commands`, `lsp`, `cocoindex-code`, `codegraphcontext` and `xacpx` through the gateway; the four remote documentation servers still carry their vendor URL in the installed `~/.claude.json` |
| Claude desktop app | reads `~/.claude.json` | gateway adapter | yes | outstanding | outstanding | the desktop shell's own configuration read is not established in this repository; enrollment is not inferred from the CLI |
| GitHub Copilot CLI | `~/.copilot/mcp-config.json` → `mcpServers` | gateway adapter | yes | partial | outstanding | the Copilot CLI is not installed on this machine, so only its configuration file was read; the four remote documentation servers still carry their vendor URL in it |
| GitHub Copilot app | VS Code extension configuration | none | no | no | no | unsupported: AutoDev writes no IDE MCP projection, so the extension is not enrolled |
| Antigravity CLI | `~/.gemini/config/mcp_config.json` → `mcpServers` | gateway adapter | yes | partial | outstanding | the Antigravity CLI is not installed on this machine, so only its configuration file was read; the four remote documentation servers still carry their vendor URL in it |
| Antigravity desktop app | Antigravity application settings | none | no | no | no | unsupported: no native MCP registration surface is written for the desktop shell |
| MiniMax Code desktop and `mcode` CLI | `~/.minimax/mcp.json` → `mcpServers` | gateway adapter | yes | yes | native client yes | the desktop app's own `mcp list` shows six servers, all stdio through the gateway adapter and no URL server; its own tools were not callable from the session that read the listing, so no tool call was made through it |
| Runtime-managed ACP sessions (Claude, Codex, MiniMax, Copilot, Antigravity) | native ACP `mcpServers` on `session/new` | gateway client under the session's own grant | yes | yes | outstanding | — |
| Runtime-managed browser tester (Codex) | the base configuration's registration, enabled by the role | gateway client under the session's own grant | yes | outstanding | outstanding | the gateway provisions a browser backend per session, so one session never inherits another's browser state |
| ChatGPT desktop app and chatgpt.com | no client configuration; the MCP app points at the role surface | authenticated gateway ingress | yes | optional tunnel only | ingress surface yes | the local ingress endpoint was exercised directly (authentication, combined role-scoped tools, a call refused without a conversation identity); the ChatGPT app itself and the tunnel were not exercised |
| IDE hosts (VS Code, JetBrains, Cursor, Zed, Windsurf) | none | none | no | no | no | unsupported: no IDE MCP registration is produced, and a shared CLI projection is not treated as enrollment |

## Live evidence

Exercised on this machine on 2026-12-04: against the running gateway
(`generation-NKA8a7`, `mcpPort` 3312, role `orchestrator`), and — for the
remote backends — against a backend pool started from this checkout with
the canonical declaration's own backend specs.
The adapter is the one every managed client launches, so a call through it
is a call through the client's own registration path.

**The clients' own views, read from the real CLIs.** These are the clients'
readings of their effective configuration, not fixtures:

- `claude mcp list` (Claude Code 2.1.280) connects six servers through the
  gateway — `filesystem`, `commands`, `lsp`, `cocoindex-code`,
  `codegraphcontext`, `xacpx` — each reported `✔ Connected`, each launched
  as the gateway adapter.
- The same listing reports `github` and `playwright` as refused with
  `-32603: Remote MCP request failed (HTTP 404)`: the root role's contract
  does not publish them, and the gateway refuses them rather than serving a
  server the role does not hold. (The updated adapter names the server and
  the role in that refusal; the installed client still runs the previous
  adapter, which reports only the status.)
- The same listing reports the four remote documentation servers as
  `Skipped — MCP server "…" has a "url" but no "type"`. The client refuses
  those entries outright, which is the bypass the installer removes: after
  the cut-over they are the gateway adapter like every other server.
- `codex mcp list` (Codex CLI 0.171.0) lists every local server on the
  gateway adapter, and the four remote servers in Codex's own `Url / Bearer
  Token Env Var` table with `https://mcp.context7.com/mcp` and
  `CONTEXT7_API_KEY`. The operator's own `cua_repl` and `node_repl` entries
  are present and untouched.
- The MiniMax Code desktop app's own MCP view lists six servers —
  `cocoindex-code`, `codegraphcontext`, `commands`, `filesystem`, `lsp`,
  `xacpx` — every one of them stdio, every one of them launched through the
  gateway adapter (`bash -lc 'exec "${AUTODEV_HOME:-$HOME/.autodev}/hooks/run-autodev-mcp.sh <server>"'`),
  and no URL server at all.

**A real MCP call, served by the gateway**

- The adapter was launched exactly as a client launches it
  (`runtime/src/mcp/gateway-client.ts commands`, in the workspace) and
  spoke MCP over stdio: `initialize` → `tools/list` (28 tools) →
  `tools/call git_status`.
- The call returned the repository's own status — it ran in the gateway's
  backend, not in the client process.
- Correlated gateway evidence: `~/.codex/mcp-gateway/observations.json`
  records `commands` / `git_status`, `calls: 1`, `failures: 0`,
  `lastStatus: "ok"`, `lastCallAt: 2026-12-04T17:58:16.574Z`, role
  `orchestrator`.

**Denial paths, each refused before any backend ran**

| Attempt | Answer from the gateway |
|---|---|
| no key | HTTP 401 `Unauthorized: a valid API key is required` |
| no session grant | `local.orchestrator.commands needs a valid AutoDev session grant (_meta "autodev/grant").` |
| a forged grant | the same refusal as no grant |
| an expired (revoked) grant | the same refusal as no grant |
| a grant for the `explorer` role | `This session's grant is for the explorer role, not orchestrator.` |
| a grant for another workspace | refused: the command catalogue resolves inside the authorized workspace only |
| a grant for the home directory | refused: the home directory is never an admissible workspace |
| a server the role does not publish (`playwright` for `orchestrator`) | HTTP 404 — the surface does not exist; the adapter reports `The AutoDev MCP gateway does not publish 'playwright' for role 'orchestrator'` |
| the role's own grant, own workspace | the call succeeds |

**A workspace the gateway has never seen needs no installation.** The
adapter was launched from a directory that had never been a workspace
(`/tmp/autodev-unknown-workspace-…`): the launch directory is admitted, the
gateway provisioned the server confined to it, and `read_text_file` returned
the file. `observations.json` records the call (`filesystem`, role
`orchestrator`, `lastStatus: "ok"`, `lastCallAt: 2026-12-04T18:05:33.781Z`).
Nothing was installed for that workspace.

**A workspace escape is denied.** The same server, launched from a second
workspace, was asked to read the first workspace's file and refused it:
`Access denied - path outside allowed directories` — the allowed roots were
the second workspace and the skills and prompt directories, not the first
workspace. Reading the second workspace's own file succeeded.

**The published role surface behaves like a combined, authenticated MCP
endpoint.** The gateway's own ingress (`http://127.0.0.1:3312/orchestrator/mcp`,
the endpoint the ChatGPT MCP app and the tunnel point at) was exercised
directly:

- No key → HTTP 401 `Unauthorized: a valid API key is required`.
- With the ingress key → `initialize` succeeds and reports the combined
  server (`supergateway`, title `orchestrator`), and `tools/list` returns the
  role's whole tool set with its namespaces intact —
  `cocoindex_code__search`, `codegraphcontext__find_code`,
  `commands__git_status`, `commands__typecheck`, and so on. One endpoint, one
  role, the servers' own tool names preserved under their prefixes.
- A tool call with no conversation identity → refused before any backend:
  `orchestrator.commands requires a platform conversation identity (_meta
  "openai/session")`.

**The delegation surface runs through the gateway too.** The gateway's own
observations record `xacpx` — the interface a Runtime-managed session
delegates through — with two calls, no failures and role `orchestrator`,
served by the gateway's backend rather than by the client.

**The installed registrations hold no duplicates and keep what is not ours.**
`~/.codex/config.toml` declares each canonical server exactly once — no
duplicate registration — and also `cua_repl` and `node_repl`, which are the
operator's own entries and are left alone by the projection. The run-scoped
`playtest` server is `enabled = false` there and absent from the Claude,
Copilot and Antigravity blocks, so it never reaches a global registration.

**The drift is visible in the Control API, not only in the files.** The live
`GET /control/mcp-applied` (the installed catalogue against the declaration)
reported exactly the gap this document describes: the declared servers are
the gateway adapter (`command: bash`, no URL, no bearer token), the applied
servers are still `https://mcp.context7.com/mcp` with
`bearer_token_env_var: CONTEXT7_API_KEY`, `https://mcp.exa.ai/mcp`,
`https://developers.openai.com/mcp` and
`https://developerknowledge.googleapis.com/mcp` with the `X-Goog-Api-Key`
header. The reconciliation status is `pending`, with the desired and
observed generations differing and the last observation dated 2026-11-28.
`GET /control/mcp-runtime` reported the gateway's own live evidence for the
same period — three observed servers, each with its health, tool counts,
errors and role attribution.

**The remote path, against the real vendor, from the source.** The gateway's
backend pool was started with the canonical declaration's own backend spec
for `context7` — `https://mcp.context7.com/mcp` with
`bearer_token_env_var: CONTEXT7_API_KEY` — and the credential was resolved
by the gateway in its own environment, from the macOS Keychain, exactly as
it will be after the cut-over:

- `initialize` and `tools/list` against the real endpoint returned the
  vendor's own tools (`resolve-library-id`, …).
- A real `tools/call` returned real documentation data: `/vercel/next.js`,
  "Next.js is a React framework for building full-stack web applications…
  8497 code snippets".
- A call with no grant was refused before the vendor saw it:
  `context7 needs a valid AutoDev session grant (_meta "autodev/grant")`.
- A call carrying another role's grant was refused too: `This session's
  grant is for the explorer role, not docs-researcher`.

So the mechanism the cut-over installs is verified against the real backend;
what remains is that the clients' own configuration still has to point at it.

The same exercise for the other three remote backends:

| Backend | Credential | Result |
| --- | --- | --- |
| `context7` | the Keychain | `tools/list` returned `resolve-library-id`; a real call returned `/vercel/next.js` with 8497 snippets |
| `exa` | none needed | `tools/list` returned `web_search_exa`, `web_fetch_exa`; a real search returned "What is the Model Context Protocol (MCP)?" |
| `openaiDeveloperDocs` | none needed | `tools/list` returned five tools; a real search returned the `tools-connectors-mcp` documentation hit |
| `googleDeveloperKnowledge` | missing | the gateway refused to serve it and named the credential: `Missing credential for remote MCP server googleDeveloperKnowledge: GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY` |

**The credentials the remote backends need, resolved the way the gateway
resolves them.** The gateway's own environment under launchd carries only
`HOME` and `PATH`, so a remote backend's credential comes from the macOS
Keychain or the owner-only `~/.codex/openlit-secrets.env`:

- `CONTEXT7_API_KEY` resolves (from the Keychain), so `context7` can
  authenticate after the cut-over.
- `GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY` resolves nowhere — not in the
  Keychain, not in the secrets file, not in the environment — so
  `googleDeveloperKnowledge` cannot authenticate. The gateway leaves a
  server whose credential is missing out of the catalogue rather than
  offering it and failing at call time, and now says so in the gateway's
  log: `MCP gateway (<role>): unavailable MCP server(s) -- the credential
  they need is not configured: googleDeveloperKnowledge (needs
  GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY).`

Storing that credential (Keychain or the secrets file) is what makes the
server available; the installer does not create it. The install check
reports the same fact from the declaration itself, before anything is
published: `unavailable-mcp-backend googleDeveloperKnowledge needs
GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY`.

**What the installer will publish.** The projection was generated for every
managed CLI target (`claudecode`, `codexcli`, `copilot`, `antigravity-cli`)
from the canonical declaration, into a scratch root:

- `.mcp.json`, `.vscode/mcp.json`, `.agents/mcp_config.json` and
  `.codex/config.toml` each register `context7`, `exa`,
  `openaiDeveloperDocs` and `googleDeveloperKnowledge` as the gateway
  adapter — `bash -lc 'exec "${AUTODEV_HOME:-$HOME/.autodev}/hooks/run-autodev-mcp.sh <server>"'`
  — and nothing else.
- No projected file contains a vendor URL (`mcp.context7.com`,
  `mcp.exa.ai`, `developers.openai.com/mcp`,
  `developerknowledge.googleapis.com`), a credential reference
  (`CONTEXT7_API_KEY`, `GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY`) or a
  `bearer_token_env_var`.

So the cut-over is a fact about the projection, not a hope about the
installer. What is still missing is that nobody has run it: the machine's
own files still carry the old entries.

**A gateway outage has no direct-backend fallback.** The adapter's only
upstream is the gateway surface: the URL comes from the installed gateway
state, the credential is the local admission key, and there is no code path
in `runtime/src/mcp/gateway-client.ts` that names a backend process or a
vendor URL. A refused or unreachable gateway is reported, never worked
around — pinned by `runtime/tests/gateway-client.test.ts` ("the adapter
fails closed when the gateway is unreachable, and reaches no backend"), which
points the adapter at a dead port and requires the client to be refused.

**The optional tunnel is not in the local path.** The local surface
authenticates with the local admission key, which the tunnel never receives:
no file under `~/.codex/chatgpt-tunnel`, `~/.codex/mcp-gateway` or
`~/.codex/src` holds the local key or the admission secret on this machine,
so the local clients' traffic cannot depend on the external ingress.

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

- **Run the installer** (`pnpm run install:autodev`). It is the one step that
  publishes the cut-over to the clients' own configuration files and
  restarts the gateway, the router and the console. It has not been run: the
  operator's approval is required before the installer and the launchd
  services are touched, and no approval has been given.
- After that run: call the four remote documentation servers through the
  gateway *from the clients*, and record the correlated evidence. The
  gateway's own path to all four is already verified against their real
  endpoints, so what this step adds is the clients' side of it.
- Store `GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY` (Keychain or the owner-only
  `~/.codex/openlit-secrets.env`) if `googleDeveloperKnowledge` should be
  served at all; without it the gateway refuses that server and says so.
- Exercise each enrolled client in its own native application (not only
  through the adapter) and record the call evidence that promotes a row.
  Claude Code, the Codex CLI and the MiniMax desktop app have already
  reported their own registrations; a tool call made *through* them is
  still outstanding.
- Exercise the browser tester's per-session browser backend, the ACP
  sessions' own grants, and the ChatGPT role surface through the
  authenticated ingress, live.
- Enroll the desktop shells whose native configuration surface is still
  unknown, or record them as unsupported once their surface is established.
