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

Install reconciliation pins its Supergateway executable, probe and local backend
commands to the immutable Runtime generation running the reconciliation CLI.
It does not build a candidate from the mutable `$CODEX_HOME/src` link, whose
target another install can advance during a probe. The installed gateway CLI
imports its platform service from within that same physical generation. The
LaunchAgent and its backends likewise use one physical generation, and the
generation check loads the CLI and its policy-review dependency from the
published tree. The Runtime inventory also carries `mcp/launcher.ts` explicitly,
because confined backends resolve it by filesystem path.

The host-qualified production dependency-closure check for the sandboxed
AutoDev MCP took 19.5 seconds end to end. The backend pool allows 30 seconds for
a cold initialize and tool-catalogue discovery, while routine backend requests
keep their existing 15-second default. The install probe gives MCP initialization
a 35-second deadline so its client does not expire before the backend pool's
cold-start budget.

A failed Supergateway preflight reports its phase, sanitized error class/code,
and a recognized source module basename and line. Inventory contract failures
also report a stable diagnostic code; Zod failures report allowlisted issue
codes and schema fields. It omits messages, arbitrary record keys, runtime
paths, input values and credentials.

The canonical declaration `.rulesync/mcp.jsonc` states this twice, on purpose:

- `mcpServers` — the registrations clients project. Every entry is the
  gateway-facing adapter; none names a backend URL or a process.
- `gatewayBackends` — the remote backends the gateway itself owns, with the
  credential references it resolves in its own environment. RuleSync ignores
  this section, so no client configuration can inherit a backend address or a
  credential reference.

A remote backend is published per role, exactly like a local one. The gateway's
own surface list for `context7` is `local-docs-researcher-context7` and
`local-explorer-context7`; `exa` is `local-docs-researcher-exa` and
`local-smart-exa`; `openaiDeveloperDocs` is `local-docs-researcher-openaiDeveloperDocs`
and `local-smart-openaiDeveloperDocs`. No other role has a surface for them,
and a call on any other role is refused before a vendor is contacted.

## Matrix

"installed" means the machine's own configuration already carries the
gateway-mediated registration for that client, read back from the file that
client reads. Every managed client the installer has published to carries the
adapter for **all** canonical servers, the four remote documentation servers
included: no client configuration holds a vendor URL or a credential reference
any more. The one client the installer has not published to yet is the Claude
desktop app, whose projection is implemented but awaits an install (below).

| Client                                                                      | Registration the client reads                                                                               | Mechanism                                    | implemented | installed         | live-verified                     | unsupported / outstanding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------- | ----------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex CLI                                                                   | `$CODEX_HOME/config.toml` → `[mcp_servers.*]`                                                               | gateway adapter                              | yes         | yes               | native client view + adapter call | `codex mcp list` shows every canonical server — the four remote documentation servers included — on the adapter, with no vendor URL and no bearer token; the projection writes the servers the `orchestrator` contract holds as `enabled = true` and the ones it does not hold as `enabled = false`; the operator's own `cua_repl` and `node_repl` are untouched; a real call through the adapter was served by the gateway (`commands` / `git_status`, `context7` / `resolve-library-id`, `exa` / `web_search_exa`)                                                                                                                                                                                                                                                                                                                                                 |
| Codex desktop app                                                           | same `config.toml`, plus the bundled plugin's own `.mcp.json`                                               | gateway adapter                              | yes         | yes               | outstanding                       | the desktop shell reads the same `$CODEX_HOME/config.toml` the installer writes, and the installer re-asserts the bundled plugin's own gates in its cache, so its registration surface is known from this repository; the shell itself was not exercised live, and it cannot be on this machine while the Codex account is at its usage limit — the same limit that answers `codex exec`. `codex_app` is a Codex-owned bundled plugin whose cache Codex rewrites; it is not an AutoDev backend and is outside the gateway's ownership                                                                                                                                                                                                                                                                                                                                |
| Claude Code                                                                 | `~/.claude.json` → `mcpServers`                                                                             | gateway adapter                              | yes         | yes               | native client yes                 | `claude mcp list` connects `filesystem`, `commands`, `lsp`, `cocoindex-code`, `codegraphcontext` and `xacpx` through the gateway (`✔ Connected`); the four remote documentation servers are now adapter registrations too, and the root `orchestrator` role is refused them because the orchestrator's contract does not hold them — the roles that do hold them served real calls (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Claude desktop app                                                          | `~/Library/Application Support/Claude/claude_desktop_config.json` → `mcpServers`                            | gateway adapter, projected by the installer  | yes         | no                | outstanding                       | the desktop app does not read Claude Code's file: it owns `~/Library/Application Support/Claude/claude_desktop_config.json` and reads the `mcpServers` map from it — its own bundle names that file and refuses a server that has a URL and no command. RuleSync has no target for it, so the installer projects the canonical `claudedesktop` section into that file itself, preserving the app's other keys and any server the operator configured themselves; the projection is implemented (`runtime/src/platform/install-materializer.ts`, pinned by `runtime/tests/claude-desktop-mcp.test.ts`), and the read-only check reports the twelve managed servers as missing on this machine because the file still carries an empty `mcpServers` map — publishing it takes an install, which needs the operator's approval. The shell's own MCP view was not driven |
| GitHub Copilot CLI                                                          | `~/.copilot/mcp-config.json` → `mcpServers`                                                                 | gateway adapter                              | yes         | yes               | native client view                | the Copilot CLI is installed as this repository's dev dependency, and the installer's own resolver finds it (`findCopilotBinary`), so the installer projects the `copilotcli` target for it. `copilot mcp list` reads the file the CLI reads and lists the twelve AutoDev servers, every one of them `(local)` and launched through the gateway adapter. The CLI's own built-ins — `computer-use` and the `github-mcp-server` HTTP server — are Copilot's, not AutoDev registrations, and are left alone                                                                                                                                                                                                                                                                                                                                                             |
| GitHub Copilot app                                                          | VS Code extension configuration                                                                             | none                                         | no          | no                | no                                | unsupported: AutoDev writes no IDE MCP projection, so the extension is not enrolled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Antigravity CLI                                                             | `~/.gemini/config/mcp_config.json` → `mcpServers`                                                           | gateway adapter                              | yes         | yes               | native client view                | `agy mcp list` (Antigravity CLI 1.5.25, `~/.local/bin/agy`) lists twelve stdio servers — `cocoindex-code`, `codegraphcontext`, `commands`, `context7`, `exa`, `filesystem`, `github`, `googleDeveloperKnowledge`, `lsp`, `openaiDeveloperDocs`, `playwright`, `xacpx` — every one of them launched through the gateway adapter, with no URL server. The run-scoped `playtest` server is absent, by design                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Antigravity IDE/App                                                         | Global `~/.gemini/config/mcp_config.json` or workspace `<workspace>/.agents/mcp_config.json` → `mcpServers` | gateway adapter                              | yes         | global CLI config | no                                | Google now documents the IDE MCP Store and both config scopes; the stdio `cwd` setting controls the server process directory ([Antigravity MCP docs](https://antigravity.google/docs/mcp/)). AutoDev currently materializes the global target when `agy` is detected and does not write workspace-local configs. IDE Roots behavior is unqualified, so a global server without an admitted Roots response cannot infer the selected folder from its process cwd; workspace-local config must set an explicit cwd when Roots are unavailable                                                                                                                                                                                                                                                                                                                          |
| MiniMax Code desktop and `mcode` CLI                                        | `~/.minimax/mcp.json` → `mcpServers`                                                                        | gateway adapter                              | yes         | yes               | native client view                | the desktop app's own `mcp list` shows six servers, all stdio through the gateway adapter and no URL server. Those six are exactly the orchestrator contract's server set (`filesystem`, `lsp`, `cocoindex-code`, `codegraphcontext`, `xacpx`, `commands`): the app's profile is derived from `roles.orchestrator.mcp`, so the four remote documentation servers are absent from it because the orchestrator does not hold them, not because the cut-over left them out. Its own tools were not callable from the session that read the listing, so no tool call was made through it                                                                                                                                                                                                                                                                                 |
| Runtime-managed ACP sessions (Claude, Codex, MiniMax, Copilot, Antigravity) | native ACP `mcpServers` on `session/new`                                                                    | gateway client under the session's own grant | yes         | yes               | outstanding                       | the sessions are enrolled with the gateway client under their own grant, but their grants were not exercised live: driving one needs a provider session, and this machine's accounts are exhausted (`codex exec` answers `You've hit your usage limit … try again at Dec 10th, 2026 2:37 AM`; `claude -p` answers `Failed to authenticate: OAuth session expired and could not be refreshed`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Runtime-managed browser tester (Codex)                                      | the base configuration's registration, enabled by the role                                                  | gateway client under the session's own grant | yes         | outstanding       | outstanding                       | the gateway provisions a browser backend per session, so one session never inherits another's browser state; the tester's own session is blocked by the same provider account state as the ACP sessions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ChatGPT desktop app and chatgpt.com                                         | no client configuration; the MCP app points at the role surface                                             | authenticated gateway ingress                | yes         | yes               | ingress surface yes               | the local ingress endpoint was exercised directly (authentication, combined role-scoped tools, a call refused without a conversation identity), and the external ingress is live: `GET /control/chatgpt-tunnel` reports it configured, enabled and ready for the `orchestrator` role on the current generation; it forwarded 449 commands and acknowledged 221 notifications for the platform on 2026-12-04, and it re-registered its channel on the current generation at 08:32 on 2026-12-05; the ChatGPT app's own session was not driven by hand                                                                                                                                                                                                                                                                                                                 |
| IDE hosts (VS Code, JetBrains, Cursor, Zed, Windsurf)                       | none                                                                                                        | none                                         | no          | no                | no                                | unsupported: no IDE MCP registration is produced, and a shared CLI projection is not treated as enrollment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Live evidence

Exercised on this machine, against the gateway generation that is running now
(`generation-UsPxPj`, health 3311, `mcpPort` 3312, Control API 4101). The
cut-over install of 2026-12-04 produced `generation-lz0FZs`; a later install
on 2026-12-05 at 08:29 produced the generation that serves the calls below, and
that install also published this repository's fixes to the installed runtime
(`~/.codex/src/mcp/gateway-client.ts` carries the new refusal wording and
`~/.codex/src/mcp/chatgpt-backend-pool.ts` the role attribution). The adapter
is the one every managed client launches, so a call through it is a call
through the client's own registration path.

**The cut-over is installed in the clients' own configuration.** The machine's
installation was refreshed today, and the gateway's own state records it: the
generation directory `~/.codex/mcp-gateway/generation-UsPxPj` was written at
08:29 local time with the new `backend-pool.json`, `supergateway.json` and the
re-rendered LaunchAgent, and the gateway process (pid 54253,
`cli/mcp-gateway-service.ts run`) started at 08:29:53. The earlier cut-over
install of 2026-12-04 produced
`generation-lz0FZs`; today's install carries this repository's fixes into the
installed runtime. The clients' configuration now carries the cut-over:

- `~/.codex/config.toml`, `~/.claude.json`, `~/.copilot/mcp-config.json` and
  `~/.gemini/config/mcp_config.json` each register `context7`, `exa`,
  `openaiDeveloperDocs` and `googleDeveloperKnowledge` as the gateway adapter
  — `bash -lc 'exec "${AUTODEV_HOME:-$HOME/.autodev}/hooks/run-autodev-mcp.sh
<server>"'` — and hold no vendor URL and no credential reference.
  `~/.minimax/mcp.json` carries the orchestrator's six servers on the same
  adapter. The Claude desktop app's own file
  (`~/Library/Application Support/Claude/claude_desktop_config.json`) still
  carries an empty `mcpServers` map, because the installer has not published
  to it yet (below).
- The gateway's own applied catalogue
  (`~/.codex/provider-runtime/mcp-servers.json`) is the gateway's _backend_
  view by design: it names the remote URL and the credential reference the
  gateway resolves itself. Rendered from `.rulesync/mcp.jsonc`, all 14 entries
  are identical to the installed file, so the applied state and the declaration
  describe the same set.
- `get-mcp-applied` reports `convergence: "converged"` with
  `desiredGeneration` and `observedGeneration` equal
  (`41a1565f89d773b1c96555ce89dd8aebf3823eb816f329abedbd77add64b3bbe`), and
  `get-mcp-runtime` reports the gateway's own live evidence for the
  same period — observed servers with their health, tool counts, errors and
  role attribution.
- The read-only install check (`bash scripts/install.sh --check`) exits **1**.
  It reports one credential fact — `unavailable-mcp-backend
googleDeveloperKnowledge needs GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY` — the
  Claude desktop app's own drift (`missing-or-drifted Claude desktop MCP
servers: cocoindex-code, codegraphcontext, commands, context7, exa,
filesystem, github, googleDeveloperKnowledge, lsp, openaiDeveloperDocs,
playwright, xacpx`, because the app's file still carries an empty
  `mcpServers` map) and
  drift lines: the installed runtime source generation, its protected
  dependency closure, and every runtime module whose checkout contents differ
  from the installed copy. The drift is the checkout having moved past the
  installed runtime — this revision's two fixed modules are installed now, and
  what remains is the modules other sessions are editing (for example
  `runtime/src/router/quota-poll.ts` when this was written) — and the check
  names exactly the modules that differ. It keeps exiting 1 until an install
  publishes the checkout; every other check it runs passes.

**The clients' own views, read from the real CLIs.** These are the clients'
readings of their effective configuration, not fixtures:

- `codex mcp list` (Codex CLI 0.171.0) lists every canonical server on the
  gateway adapter — `cocoindex-code`, `codegraphcontext`, `commands`,
  `context7`, `exa`, `filesystem`, `github`, `googleDeveloperKnowledge`, `lsp`,
  `openaiDeveloperDocs`, `playtest`, `playwright`, `xacpx` — with no URL
  server and no bearer-token column. The operator's own `cua_repl` and
  `node_repl` entries are present and untouched. The projection is role-aware:
  the six servers the `orchestrator` contract holds (`filesystem`, `commands`,
  `lsp`, `cocoindex-code`, `codegraphcontext`, `xacpx`) are written
  `enabled = true`, and the ones it does not hold — the four remote
  documentation servers, `github`, `playwright` and `playtest` — are written
  `enabled = false`, so Codex does not even attempt them, while the roles that
  do hold them connect the same adapter registration.
- `claude mcp list` (Claude Code 2.1.280) connects six servers through the
  gateway — `filesystem`, `commands`, `lsp`, `cocoindex-code`,
  `codegraphcontext`, `xacpx` — each reported `✔ Connected`, each launched as
  the gateway adapter.
- The same listing reports `github`, `playwright`, `openaiDeveloperDocs`,
  `context7`, `googleDeveloperKnowledge` and `exa` as refused with
  `-32603: The AutoDev MCP gateway does not publish '…' for role
'orchestrator'. Either the role's contract does not grant this server, or the
gateway cannot serve it (for example because a backend credential is
missing). Run 'pnpm run install:autodev --check' to see which.` (the client
  redacts the server name and the tail of the sentence in its own output, but
  the two-cause wording is the installed adapter's, read back from a live
  client session: the refusal names both causes and points at the check that
  tells them apart).
  The root `orchestrator` role's contract does not hold those
  servers, and the gateway refuses them rather than serving a server the role
  does not hold. The four remote documentation servers are refused for the
  same reason the local `github` server is, not because they are remote: the
  roles that do hold them are `docs-researcher`, `explorer` and `smart`.
- The MiniMax Code desktop app's own MCP view lists six servers —
  `cocoindex-code`, `codegraphcontext`, `commands`, `filesystem`, `lsp`,
  `xacpx` — every one of them stdio, every one of them launched through the
  gateway adapter, and no URL server at all.
- The Copilot CLI's own MCP view (`copilot mcp list`) lists the twelve
  AutoDev user servers — `filesystem`, `commands`, `github`, `lsp`,
  `cocoindex-code`, `codegraphcontext`, `xacpx`, `playwright`,
  `openaiDeveloperDocs`, `context7`, `googleDeveloperKnowledge`, `exa` —
  every one of them `(local)`, launched through the gateway adapter, and
  none of them a URL server. Its own built-ins (`computer-use`, and the
  `github-mcp-server` HTTP server) are Copilot's and are not AutoDev
  registrations.
- The Antigravity CLI's own MCP view (`agy mcp list`, Antigravity CLI 1.5.25)
  lists twelve stdio servers — `cocoindex-code`, `codegraphcontext`,
  `commands`, `context7`, `exa`, `filesystem`, `github`,
  `googleDeveloperKnowledge`, `lsp`, `openaiDeveloperDocs`, `playwright`,
  `xacpx` — every one of them launched through the gateway adapter, with no
  URL server. The run-scoped `playtest` server is not among them.
- Scanning every client configuration this machine carries —
  `~/.codex/config.toml`, `~/.claude.json`, `~/.copilot/mcp-config.json`,
  `~/.gemini/config/mcp_config.json`, `~/.minimax/mcp.json` and
  `~/Library/Application Support/Claude/claude_desktop_config.json` — for the
  four vendor URLs the gateway owns (`mcp.context7.com`, `mcp.exa.ai`,
  `developers.openai.com/mcp`, `developerknowledge.googleapis.com`) finds
  **0 hits**. The only place those addresses exist is the gateway's own
  backend catalogue.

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

**The remote documentation servers, live, through the running gateway.** These
are the calls that the cut-over exists for: a client's registration, the
gateway's role-scoped surface, the vendor. Each was made through the adapter
the client launches, in the role that holds the server:

| Backend                    | Role              | Live result through the gateway                                                                                                                                                                                                                                        |
| -------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context7`                 | `docs-researcher` | `tools/list` returned `resolve-library-id`, `query-docs`; a real `tools/call resolve-library-id` returned the vendor's own data — `/reactjs/react.dev`, "React.dev is the official documentation website for React…", 5030 code snippets                               |
| `exa`                      | `docs-researcher` | `tools/list` returned `web_search_exa`, `web_fetch_exa`; a real `tools/call web_search_exa` returned the MCP specification at `https://modelcontextprotocol.io/specification/2026-07-28`                                                                               |
| `openaiDeveloperDocs`      | `docs-researcher` | `tools/list` returned `search_openai_docs`, `list_openai_docs`, `fetch_openai_doc`, `list_api_endpoints`, `get_openapi_spec`; a real `tools/call search_openai_docs` returned the vendor's own hit `https://developers.openai.com/api/docs/guides/streaming-responses` |
| `googleDeveloperKnowledge` | `docs-researcher` | refused: the server is not published, because the credential it needs is not configured (below). The refusal happens at the surface, before any vendor is contacted                                                                                                    |

Correlated gateway evidence, from the gateway's own ledger
(`~/.codex/mcp-gateway/observations.json`): on the current generation
`context7` is recorded with `calls: 2`, `failures: 0` and a role attribution
of `{"role": "docs-researcher", "lastCallAt": "2026-12-05T13:37:50.696Z",
"lastStatus": "ok"}` — the role the caller's grant was verified against before
the request reached the vendor. `exa` is recorded next to it with `calls: 1`,
`failures: 0`, `tools: [{"name": "web_search_exa", "calls": 1, "failures":
0}]` and the same role attribution, from the call made on this generation at
14:05 UTC; `openaiDeveloperDocs` is recorded the same way from the call made
after it. On the previous generation the same ledger held `context7: calls 2,
failures: 1` (the failure is the deliberate call with the wrong argument shape,
which the vendor itself rejected) and `exa: calls 1, failures 0`, both without
a role, which is the gap the fix below closed. The remote traffic is recorded
next to the local servers either way, so it is the gateway's traffic.

**Denial paths, each refused before any backend ran**

| Attempt                                                                  | Answer from the gateway                                                                                                                    |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| no key                                                                   | HTTP 401 `Unauthorized: a valid API key is required`                                                                                       |
| no session grant                                                         | `local.orchestrator.commands needs a valid AutoDev session grant (_meta "autodev/grant").`                                                 |
| a forged grant                                                           | the same refusal as no grant                                                                                                               |
| an expired (revoked) grant                                               | the same refusal as no grant                                                                                                               |
| a grant for the `explorer` role                                          | `This session's grant is for the explorer role, not orchestrator.`                                                                         |
| a grant for another workspace                                            | refused: the command catalogue resolves inside the authorized workspace only                                                               |
| a grant for the home directory                                           | refused: the home directory is never an admissible workspace                                                                               |
| a server the role does not publish (`playwright` for `orchestrator`)     | HTTP 404 — the surface does not exist; the adapter reports `The AutoDev MCP gateway does not publish 'playwright' for role 'orchestrator'` |
| a remote server the role does not hold (`context7` for `orchestrator`)   | HTTP 404 — the same refusal; the surface list names only the roles that hold it                                                            |
| a remote server whose credential is missing (`googleDeveloperKnowledge`) | HTTP 404 — the server is omitted from the catalogue rather than served without its credential                                              |
| the role's own grant, own workspace                                      | the call succeeds                                                                                                                          |

**A remote backend's own denial paths, live, through the public local
surface.** The gateway's own local surface for a remote server
(`http://127.0.0.1:3312/local/docs-researcher/context7/mcp`, with the local
admission key) was called directly, the way an adversarial client would, and
each attempt was answered by the gateway's backend pool:

| Attempt on `local.docs-researcher.context7` | Answer                                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| no session grant                            | `context7 needs a valid AutoDev session grant (_meta "autodev/grant").` — refused before the vendor was contacted |
| a grant for the `explorer` role             | `This session's grant is for the explorer role, not docs-researcher.` — refused before the vendor was contacted   |
| a grant for the `docs-researcher` role      | the call reached the vendor and returned the vendor's own library data (`/reactjs/react.dev`)                     |

A remote backend has no workspace of its own — it is shared by the role that
publishes it — so its authority is the caller's role, and the grant's
workspace confines nothing for it. Workspace confinement is the local
servers' boundary: the `commands` server refuses a home-directory grant,
because the command catalogue resolves inside the authorized workspace only.
The adapter never issues a home-directory grant in the first place: it admits
the client's launch directory, and the home directory is not an admissible
one.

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

**Two workspaces, one gateway, at the same time.** Two clients were launched
concurrently from two different workspaces — the repository and a directory
the gateway had never seen — and each asked the `filesystem` server for its
allowed directories:

- the repository's client was answered with the repository's own path and the
  shared skills and prompt roots;
- the second client's was answered with its own temporary directory (plus the
  shared roots) and not with the repository's.

Each client saw its own workspace and neither saw the other's, and the second
workspace needed no installation of any kind: the launch directory is
admitted, and the gateway provisioned the server confined to it.

**The published role surface behaves like a combined, authenticated MCP
endpoint.** The gateway's own ingress (`http://127.0.0.1:3312/orchestrator/mcp`,
the endpoint the ChatGPT MCP app and the tunnel point at) was exercised
directly, on the gateway generation that is running now:

- No key → HTTP 401 `Unauthorized: a valid API key is required`.
- The local admission key (`~/.codex/mcp-gateway/local.key`) → HTTP 401 as
  well: the key that serves the local clients cannot be used on the published
  surface, and only the surface's own key
  (`~/.codex/mcp-gateway/supergateway.key`) opens it.
- With the ingress key → `initialize` succeeds and reports the combined
  server (`supergateway`, title `orchestrator`), and `tools/list` returns the
  role's whole tool set with its namespaces intact —
  `cocoindex_code__search`, `codegraphcontext__find_code`,
  `commands__git_status`, `commands__typecheck`, and so on. One endpoint, one
  role, the servers' own tool names preserved under their prefixes.
- A tool call with no conversation identity → refused before any backend:
  `orchestrator.commands requires a platform conversation identity (_meta
"openai/session")`.

The gateway's own backend pool is reachable only from the Supergateway process
beside it: its bearer token is generated in the gateway's memory and passed to
Supergateway through the environment, so it is in no file on this machine and
in no key the operator holds.

**The external ingress is live and carrying ChatGPT's traffic.** The tunnel
client is enabled (`~/.codex/chatgpt-tunnel/gateway.json`) and publishes the
combined role surface — `http://127.0.0.1:3312/orchestrator/mcp` on the `main`
channel — to OpenAI's control plane. Its own health answers `live` and `ready`,
and the Control API agrees on the current generation: `GET /control/chatgpt-tunnel`
answers `configured: true`, `enabled: true`, `ready: true`, `roles:
["orchestrator"]`. Its dispatcher's log records the traffic it carried on
2026-12-04, the generation it was written for at 15:51:23:

- 449 commands forwarded to the MCP server and 221 notifications acknowledged
  with the control plane that day, on the `main` channel, up to 16:25:55;
- 6 refusals, every one of them the platform's own stateless discovery probe
  `server/discover`, answered with HTTP 400 `Bad Request: No valid session ID
provided` and posted back to the control plane as an error rather than
  swallowed.

Those figures are 2026-12-04's, and they are dated as such rather than
presented as the current generation's traffic: the tunnel re-registered its
channel on the generation that is running now at 08:32 on 2026-12-05, and its
own traffic counters were not re-read afterwards.

That refusal is a protocol fact, not an outage: the published surface is a
stateful MCP endpoint, so a request that arrives before the session exists
has no session to answer it, and the platform's probe is exactly that. The
platform then initializes and its tool catalogue arrives — 111 tools were
published to the live ChatGPT catalogue — so the endpoint serves ChatGPT while
its stateless probe is refused. The tunnel reports the refusal rather than
hiding it.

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

**The credentials the remote backends need, resolved the way the gateway
resolves them.** The gateway's own environment under launchd carries only
`HOME` and `PATH`, so a remote backend's credential comes from the macOS
Keychain or the owner-only `~/.codex/openlit-secrets.env`:

- `CONTEXT7_API_KEY` resolves (from the Keychain), which is why the live
  `context7` call above returned the vendor's own data.
- `GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY` resolves nowhere — not in the
  Keychain, not in the secrets file, not in the environment — so
  `googleDeveloperKnowledge` cannot authenticate. The gateway leaves a
  server whose credential is missing out of the catalogue rather than
  offering it and failing at call time, and says so in the gateway's
  log: `MCP gateway (<role>): unavailable MCP server(s) -- the credential
they need is not configured: googleDeveloperKnowledge (needs
GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY).`

Storing that credential (Keychain or the secrets file) is what makes the
server available; the installer does not create it. The install check
reports the same fact from the declaration itself, before anything is
published: `unavailable-mcp-backend googleDeveloperKnowledge needs
GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY`.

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
- The LaunchAgent writes `stdout.log` and `stderr.log` under
  `$CODEX_HOME/mcp-gateway/logs/`. The local Filesystem MCP resolves the
  policy's `~/.codex/` paths against the active `CODEX_HOME` (defaulting to
  `~/.codex`) and mounts only that subdirectory read-only; gateway credentials,
  state and observations remain in the private `$CODEX_HOME/mcp-gateway/` root.

## Filesystem MCP attachment access

The canonical policy grants `~/.codex/attachments` as a read-only root for the local Filesystem MCP. It resolves against active `$CODEX_HOME` and grants only that child directory; sibling Codex files remain outside the filesystem roots.

This updates source policy. The current MCP allowlist still omits attachments; the installed Runtime and backend must be refreshed before live access is available.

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

**Live ChatGPT/ACP checkpoint (2026-12-16):** In an ordinary external conversation, unbound workspace discovery and authorization, AutoDev selection, filesystem read/edit preview and temporary write/read/delete, Git inspection, scoped test receipt recovery (6/6), CocoIndex search, lazy TypeScript LSP symbols/hover, router inventory and XACPX creation/watch/result recovery worked. CGC repeatedly reported indexing pending/in progress in that initial probe. In a subsequent external conversation the installed gateway returned the AutoDev repository alone (1,832 files, 11,817 functions, 191 classes, 1,774 modules), exact `runCodeGraphWorker`, caller `runEntryPoint`, and real callees; LSP independently located the implementation. Post-install follow-up: the scoped lifecycle/gateway suite passed 25/25 with unverified input freshness; two live recovery attempts advanced for several minutes and failed at checkout freshness during concurrent edits. This reproduces the current failure mode; it does not establish the original pending cause. Subsequent focused source tests passed 29/29 (freshness unverified), including asynchronous checkout observation, cancelled lease cleanup and interrupted-mutation replay fencing. After another deployment, the live gateway exposed active indexing stage/age and again rejected checkout drift. The expanded working-tree identity and graph file-coverage suite passed 32/32 with unchanged inputs; root/Runtime/Console typecheck passed with unchanged inputs. Source changes avoid rebuilds on Git metadata-only transitions, inspect hidden Git paths, and require graph file counts to match verified worker coverage. Freshness after a settled edit, actual incremental refresh, automated orphan reconciliation, unindexed and concurrent workspace recovery/isolation, and installed qualification of the new lifecycle remain open. Require pre/post-checkout freshness, worker attempt age and last-success/failure diagnostics, exact linked-symbol and relationship evidence, and coordinated deployment before final acceptance. Further CGC source qualification: matching normal-exit guard receipts allow verified recovery after coordinator death (33/33 baseline tests with unchanged inputs); unverified signal settlement remains fenced. The upstream-managed discovery/content inventory and exact graph file path comparison replace independent Git-derived freshness, and indexing completion now rejects failed-file summaries. The exact pinned upstream Python modules compile after the patch and a second application makes no changes. Require the installed-package host regression, settled and repeated dirty edits, ignored/re-included and unsupported files, foreign graph denial, and live source/LSP relationship cross-validation before closing. `git_push` was not in the 24-command exposed inventory; approval, live gateway and host schema convergence require inspection. The direct orchestrator documentation denials are expected under the canonical role contract and combined union discovery. Task `task-7ed1ed01-a54` rejected MiniMax ACP configuration before prompt submission, then completed on Codex; the worker reported all four role-granted remote documentation MCPs absent (and reported filesystem, commands and LSP present). This is a reported native session inventory mismatch, not a direct remote-service failure; the requested documentation calls did not run. Require actual session inventory and authorized tool-call evidence, negative grant checks, and typed failure on missing required tools. Track root-cause fixes in [TODO](TODO.md); no broader grants, provider-specific bypass or direct backend fallback. The idle goal probe was unqualified/not observed; it does not establish a continuation failure.

**Managed Codex registration follow-up (2026-12-16):** The pinned Codex ACP 2.14.1 `createSessionConfig` deduplicates incoming session registrations against all native configuration layers, including disabled orchestrator entries. Disabling that filter alone is insufficient: an isolated native `codex mcp list --json` regression reproduced inherited `enabled = false` on a requested server. The source correction makes the existing session/new registration authoritative, suppresses ungranted managed entries, and explicitly enables and requires the requested servers at the adapter's configuration boundary. No role contract or gateway grant was broadened. The patched dependency installation and actual provider-session inventory qualification remain pending; confirm required startup failures are typed, inherited custom MCPs and tool allowlists cannot leak, and all four documentation tools actually run. The live delegation retry failed before MCP initialization (orchestrator.xacpx exited with code 2). A current hosted inventory exposed 120 tools in 13 namespaces, with 24 Commands tools; `git_push` and `run_script` are missing. All four direct documentation calls returned role denials as intended. The source catalogue contains `git_push`; approval and installed-versus-hosted schema convergence must be checked separately. The goal registered and returned `awaiting_identity` / continuation transport `unqualified`, not a successful browser enrollment. Do not infer a new browser defect solely from that state.

**Codex ACP 2.16.1 rebase (2026-12-18):** The managed-registration patch now applies to Codex ACP 2.16.1 (`patches/@agentclientprotocol__codex-acp@2.16.1.patch`), and the pinned Codex CLI is 0.178.0, the minimum that release declares. Three conflicts needed resolving by hand. `newSession` keeps upstream's new `selectedCapabilityRoots` with the patch's `thread/start` failure mapping. The managed `mcp_servers` merge uses upstream's renamed `config3` binding. The managed 20-second startup wait now sits under upstream's condition, which no longer checks `mcpServerStartupVersion !== null`. Live managed-session qualification on 2.16.1 is still pending.

**Managed native tool-filter follow-up (2026-12-26):** Native Codex ACP must not let a same-name standalone registration's inherited `enabled_tools` or `disabled_tools` mask the session's signed gateway tools. Only when an explicitly managed gateway registration collides with such a filter, the Runtime's gateway client verifies the handed-over session grant and reads the complete, bounded current tool-name inventory of that exact role/workspace server through `tools/list`; no tool is invoked. The adapter installs those exact names as its native allowlist, clears the stale denylist, and verifies the resulting thread-scoped inventory matches it. Missing, partial, invalid or changed inventory refuses startup as `tool_channel_unavailable` before a prompt. Ordinary native registrations and unrelated filters are untouched; gateway authorization and role tool limits remain authoritative. Offline pinned-Codex fixtures exercise the stale-filter collision and missing required docs channel, without actual vendor calls.

**Post-install checkpoint (2026-12-16):** Existing conversation retained its workspace and goal; XACPX accepted and recovered `task-b93d962d-c01`. MiniMax confirmed allocated model/effort and submitted its prompt, then returned Token Plan limit 2056. No documentation call was observed, and the Router still selected MiniMax; provider allocation owns that separate failure. The initial native Codex merge/launch tests passed 2/2 (`bf5bdd3cb48843f9bcb815b9e88ecdc0`, input freshness unverified). Source follow-up extends the pinned adapter's single registration path to suppress inherited ungranted custom/project MCPs, check actual thread-scoped ready/nonempty inventories before prompting, reject cyclic discovery, and emit a sanitized typed tool-channel-unavailable rejection. Exact tool-level equality, reconnect/restart and remaining provider transports are still open. The expanded offline host fixture covers all four documentation MCPs through the gateway client, signed role grants, ungranted custom names and missing required startup without prompting; it has not run. Scoped dependency installation failed (`cf5811d2b5744210819a2210a61f64d8`, registry proxy HTTP 502 fetching `next` metadata during supply-chain verification). Subsequent tests and typecheck were refused by pnpm because the modified patch was not installed. Do not bypass verification. Reconcile dependency installation and lockfile before host regression/deployment. Hosted discovery in this existing refreshed conversation still had 120 tools, 24 Commands and no `git_push`/`run_script`; the updated command schema was visible. Compare the protected approved digest, installed gateway check-tools and new-chat catalogue before assigning the publication cause. Goal identity enrollment expired; unattended continuation remains unqualified.

- **Store `GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY`** (Keychain or the owner-only
  `~/.codex/openlit-secrets.env`) if `googleDeveloperKnowledge` should be
  served at all; without it the gateway refuses that server and says so.
- **A remote server called from a native client, not only through the
  adapter.** The calls above are the client's own registration path, but they
  were issued directly rather than from a client's own session. A tool call
  made _inside_ Claude Code, the Codex CLI or the MiniMax desktop app is
  still outstanding, and this machine's account state is what blocks it.
  Re-checked on 2026-12-05: `claude -p` answers `Failed to authenticate: OAuth
session expired and could not be refreshed`, and `codex exec` answers
  `You've hit your usage limit. Upgrade to Pro … try again at Dec 10th, 2026
2:37 AM` after the session and its hooks have started. Both are the
  operator's to restore — a re-login and a plan with headroom — not something
  the gateway or the installer can supply.
- The **root `orchestrator` role holds no remote server**. That is the
  execution contract's own allocation (`docs-researcher`, `explorer` and
  `smart` hold them), so a root CLI session sees those four registrations
  refused. If a root client should hold them, that is a change to
  `config/execution-contract.json`, not to the gateway.
- Exercise the browser tester's per-session browser backend and the ACP
  sessions' own grants, live. The ChatGPT role surface through the
  authenticated ingress has been exercised live, on the generation that is
  running now: 401 without a key, the combined namespaced tool set with it,
  and a call without a conversation identity refused before any backend. The
  external ingress is live and carrying the platform's traffic; the ChatGPT
  app's own session was not driven by hand.
- Enroll the desktop shells whose native configuration surface is still
  unknown, or record them as unsupported once their surface is established.
- **Publish the Claude desktop app's projection.** The installer writes it
  (below), and the read-only check reports the twelve managed servers as
  missing on this machine, because the file still carries an empty
  `mcpServers` map. Publishing it takes an install, and an install restarts
  the gateway, model-router and console services, so it waits for the
  operator's explicit approval.

## Changes in this revision

- **The Claude desktop app is enrolled, from its own configuration file.** The
  app does not read Claude Code's `~/.claude.json`: it owns
  `~/Library/Application Support/Claude/claude_desktop_config.json` and reads
  the `mcpServers` map from it — the app's own bundle names that file and
  skips a server that has a URL and no command. Nothing wrote to it, so the
  desktop app was the one supported client that reached no gateway at all.
  RuleSync has no target for it, so the installer now projects the canonical
  `claudedesktop` section into that file itself
  (`runtime/src/platform/install-materializer.ts`), from the same
  `.rulesync/mcp.jsonc` source every other client is projected from, and the
  read-only check reports the drift
  (`runtime/tests/claude-desktop-mcp.test.ts`, which also drives the
  installer's own projection entry point against a temporary home). The app's
  other keys — its preferences, its workspace paths — are preserved, and so is
  any MCP server the operator configured themselves; those are reported, not
  overwritten.
- **The Antigravity CLI is installed, and its own view confirms the cut-over.**
  The matrix said it was not installed; `agy` 1.5.25 is at
  `~/.local/bin/agy`, and `agy mcp list` lists twelve stdio servers, every one
  of them launched through the gateway adapter and none of them a URL server.
- **The remote servers were re-exercised on the generation that is running.**
  `exa` / `web_search_exa` returned the MCP specification and
  `openaiDeveloperDocs` / `search_openai_docs` returned the vendor's own
  streaming-responses page, both through the client's adapter, and the
  gateway's ledger records both with their role attribution.

- **A remote call is attributed to its role in the gateway's ledger.** The
  remote path verified the caller's grant against the backend's role before
  the request reached the vendor, but the observation it recorded carried no
  role, so the ledger showed the remote servers with an empty attribution
  while the local servers carried theirs. The pool now records the verified
  role for a remote call, pinned by `runtime/tests/remote-mcp-transport.test.ts`
  ("the gateway's ledger attributes a remote call to the backend's role"). The
  install of 2026-12-05 published it, and the running gateway now records
  `context7` with the role attribution `{"role": "docs-researcher", …}`.
- **The unpublished-surface refusal names both causes.** A server the role
  does not hold and a server the gateway cannot serve — a backend whose
  credential is missing — are both answered with HTTP 404, and the refusal
  said only that the contract does not grant the server. It now says that
  either the contract does not grant it or the gateway cannot serve it, and
  points at `pnpm run install:autodev --check`, which is the check that
  reports which of the two it is. The refusal still never names a credential
  value. The install of 2026-12-05 published this wording to the installed
  runtime, so a client launched now receives it.
