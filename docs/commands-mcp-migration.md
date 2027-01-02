# Allowlisted Commands MCP — Design and Migration Plan

> **Consumer portability target:** The [canonical command contract](autodev-console-target-state.md#allowlisted-command-execution) requires a language/toolchain-independent semantic command surface, approved reusable workspace profiles, and common selectors and security/receipt semantics. AutoDev-specific pnpm scripts, generated paths and package resolution in this migration plan describe its development profile, not universal consumer requirements. The portability migration must preserve the existing broker and fail-closed execution boundary.

> **Status:** Source implementation audited against every requirement and acceptance criterion in this plan on 2026-11-26 (see [Acceptance audit](#acceptance-audit-2026-11-26)): the unit, integration, real-OS confinement, task-store and gateway-pool task suites pass locally (75 tests), and the gaps the audit found are fixed in source. **Deployed (2026-11-26):** installed with the approved catalogue and accepted live through the installed gateway by a local client in an unregistered directory, including dependency installation, tests, Git staging and commits, native tasks and live sandbox denials (see [What is still open](#what-is-still-open)). ChatGPT-ingress and other-provider live runs, telemetry export and Console evidence remain open, as do the residuals the audit lists as blocked.
>
> **Current acceptance boundary (2026-12-03):** The unpatched installed Supergateway 4.3.1 combined endpoint reported `not-advertised`; the local Commands routes reported `ok`. A pinned Supergateway patch now passes native MCP Tasks through the combined 2025-11-25 session when exactly one backend advertises Tasks. The existing Commands backend pool still enforces task and conversation ownership; the patch does not create a task store or a parallel protocol. The combined integration test exercises discovery, creation, status, listing, result recovery on a fresh connection, cross-conversation denial and cancellation. Installed and ordinary ChatGPT acceptance are separate: rerun `pnpm autodev -- gateway check-tasks` after deployment, then verify the hosted client actually sends task-augmented calls and retrieves the result of a run crossing the [tunnel's 120-second request deadline](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). A positive discovery result is not evidence of hosted-client support.
>
> **Authority:** [AutoDev unified target state](autodev-console-target-state.md#allowlisted-command-execution) owns durable architecture and authorization requirements. This focused subsystem plan explains the rationale, proposed implementation, migration order and acceptance gates. Record observed deployment evidence in [the migration tracker](autodev-console-migration.md), and operational instructions in [local setup](local-setup.md) when implemented.

## 1. Problem and decision

ChatGPT and other agents using the shared MCP gateway can inspect and edit workspace files but need a provider-independent way to execute approved deterministic development operations. For example:

```sh
pnpm install --no-frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run lint
pnpm run lint:fix
pnpm run knip
pnpm run knip:production
pnpm run duplicates
pnpm run duplicates:similar
pnpm run format
pnpm run build
git status
git diff
git diff --cached
git log -n 30
git show HEAD
git branch --list --all
git rev-parse --verify HEAD
git blame -- path/to/file
git diff --stat
git ls-files --cached
git merge-base -- HEAD main
git restore --staged -- path/to/file
git add -- path/to/file
git add .
git commit -m "..."
```

Requiring XACPX to allocate another model for every such operation introduces latency, cost, provider availability dependencies and unnecessary inference. It can prevent completion of straightforward work such as regenerating a lockfile or running regression checks. XACPX remains the exclusive agent-delegation interface, not a command runner.

**Decision:** Retain the official filesystem MCP and add a narrow, generic `commands` MCP using existing dependencies. Expose fixed, operator-authorized executable/argument definitions as distinct MCP tools through the mandatory shared Supergateway. Do not adopt DesktopCommanderMCP or an unrestricted shell MCP for this use case.

### Alternatives considered

| Approach                                   | Benefits                                                                                                                 | Costs and decision                                                                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DesktopCommanderMCP replacing filesystem   | Maintained TypeScript project; filesystem, search, interactive terminal and background process management in one backend | Different file schemas/edit semantics; command blocklist rather than proven exact argv grants; extra configuration, process ownership and confinement work; larger surface. Not selected.    |
| Separate third-party allowlisted shell MCP | Potentially less first-party registration code                                                                           | Evaluated candidates have limited adoption, maintenance or authorization/lifecycle fit; generic shell tools require additional parsing and enforcement. Not selected absent better evidence. |
| SDK + Execa, retain filesystem             | Reuses maintained dependencies and existing authorization; distinct named tools; no new shell parser or task runner      | Requires a thin domain-specific integration and proof of lifecycle/confinement. Selected.                                                                                                    |

Dependency-first development means minimizing owned implementation, not adding a dependency merely to avoid a small composition layer. Avoid reimplementing subprocess handling, MCP transports, schema validation, telemetry or agent orchestration.

## 2. Target state and boundaries

```mermaid
flowchart TD
    P[All authorized agent providers] --> G[Shared Supergateway]
    G --> A[Canonical role and workspace authorization]
    A --> F[Existing filesystem MCP]
    A --> C[Commands MCP: SDK and Execa]
    A --> O[Other authorized MCP backends]
    C --> S[OS-confined process execution]
    S --> W[Authorized workspace and existing project toolchain]
```

The same role and workspace receive the same semantic command capabilities across providers and enrolled desktop, IDE, standalone CLI and web interfaces, whether Runtime-initiated or externally initiated. See the canonical [unified client integration target](autodev-console-target-state.md#unified-desktop-ide-cli-and-external-agent-integration). ChatGPT is not a special execution path. The backend does not require an AI provider or delegation to execute a command. There is no direct-provider connection or unsandboxed fallback.

| Responsibility                                          | Owner                                                                |
| ------------------------------------------------------- | -------------------------------------------------------------------- |
| Task bodies                                             | Existing project configuration (e.g. package.json scripts, Makefile) |
| Approved executable/argv definitions                    | One operator-controlled command catalogue                            |
| Roles, workspace grants, revocation                     | Canonical Runtime execution contract and authenticated ingress       |
| Backend declaration                                     | RuleSync MCP catalogue                                               |
| MCP protocol, discovery, task primitives                | Official MCP TypeScript SDK                                          |
| Process execution and cancellation                      | Execa                                                                |
| Schema validation                                       | Zod                                                                  |
| Transport and routing                                   | Supergateway                                                         |
| Filesystem, process, network and credential confinement | Existing OS sandbox infrastructure, generalized where necessary      |
| Observed execution                                      | Existing OpenTelemetry/OpenLIT pipeline                              |
| Installation, health, reconciliation                    | Runtime installer and existing MCP management surface                |
| Agent delegation                                        | XACPX, unchanged                                                     |

Retain `@modelcontextprotocol/server-filesystem` as the file-interaction surface for reads and edits. The Commands MCP also exposes `delete_file` and `delete_directory` as catalogued, single-path workspace mutations; it is not a substitute for ordinary file access. This migration does not by itself require removing provider-native shell tools; they remain subject to the existing execution contract.

## Implementation status (2026-11-25)

The Commands MCP is implemented, integrated and tested at the source level. It
is **not deployed**: the installer has not been run, so the installed tree, the
launchd services and the live provider surfaces still carry the previous state.

### What exists now

- `config/commands.json` is the catalogue's source and the single source of
  truth for executable/argv definitions. Every install copies it beside the
  execution contract in each Runtime home that runs a Commands MCP
  (`$AUTODEV_HOME/config/commands.json` for provider sessions,
  `$CODEX_HOME/config/commands.json` for the ChatGPT gateway) when the
  installation is activated, beside the gateway reconcile and service restart
  (`runtime/src/platform/command-catalogue-install.ts`). There is no approval
  step: AutoDev installs its own catalogue changes, including through an
  agent-run `install:autodev`. `install-check` reports an installed copy that
  differs from the checkout as drift. The installed copy is never read from a
  workspace. Until `$CODEX_HOME` holds an installed copy, the ChatGPT gateway
  leaves the Commands backend out (the installer says so) instead of failing
  its preflight; the installed revision is part of the gateway's policy
  digest, so installing a new one re-reviews the grants. Gateway backends run from the
  installed `$CODEX_HOME/src` generation, never from the checkout the
  installer was started from.
  `runtime/src/mcp/commands-catalogue.ts` validates it: bounded fixed
  executable and argv, at most 64 definitions, narrowly typed string
  parameters, and no parameter that no argument uses or argument that names no
  parameter. Every reading of a catalogue file -- the installed copy the
  backend serves and the checkout's copy the installer installs -- goes
  through `parseCommandCatalogueText`, which also refuses a key declared twice
  in one object: `JSON.parse` silently keeps the last of two equal keys, so the
  definition a reader sees could otherwise differ from the one granted.
- A parameter replaces a **whole** argument element and is never spliced into
  one. `git_commit` declares `args: ["commit", "-m", "{message}"]` with a
  `message` parameter bounded to 1..500 characters; the value reaches `git` as
  one literal argument, so a message containing `; rm -rf /` is text, not
  syntax. Nothing is ever handed to a shell.
- `runtime/src/mcp/commands-execution.ts` owns the confinement. Each command
  runs under its own macOS Seatbelt profile: default-deny, no Mach services,
  no host IPC, no network, reads limited to the workspace, the Runtime's own
  scratch and cache roots and the reviewed toolchain, and writes limited to
  the workspace and those two roots. `.env*`, `.npmrc`, `.netrc`,
  `.git-credentials`, `.ssh`, `.aws`, `.gnupg`, `.codex` and `.autodev` are
  denied by path even inside the workspace. Explicit pnpm dependency installs
  may operate on packaged `.env*` and `.npmrc` fixtures only within the canonical
  generated `node_modules/.pnpm` tree; the runtime rejects a redirected virtual
  store, and project credentials and other protected paths remain denied.
  Every descendant inherits the profile, so a repository script cannot widen it. The child environment is
  constructed from scratch: `HOME`, `TMPDIR` and the cache root point at
  Runtime-owned private directories, `PATH` holds only the approved toolchain
  directories and the workspace's own `node_modules/.bin`, and no operator
  secret, tunnel token or provider credential is inherited.
- **A command that commits is attributed to the agent that made it.** Git
  reads no host configuration at all in a confined command: `GIT_CONFIG_NOSYSTEM`
  is set and `GIT_CONFIG_GLOBAL` points at `/dev/null`, so the operator's
  global configuration -- which names credential helpers, commit templates and
  aliases outside every workspace -- is neither readable nor inherited. The
  commit identity is the Runtime's own bounded agent identity
  (`gitCommitIdentityEnv`, the same one every other AutoDev agent path commits
  under), passed in the environment. Without it Git finds no identity at all
  and refuses to commit, so the identity is what makes `git_commit` work
  rather than a convenience layered on top of it. `GIT_TERMINAL_PROMPT=0`
  keeps a confined command from waiting on a credential prompt it can never
  answer.
- **Trusted executables resolve to something that can actually run.** macOS
  ships several tools as dispatch stubs: `/usr/bin/git` is a small binary that
  loads the developer toolchain to find the real tool, and a closed sandbox
  denies that load. `resolveTrustedExecutables` therefore resolves a stub to the
  developer directory's own binary, so the confined command runs the real tool
  and the profile can name the developer toolchain as a read-only root. The
  stub's own `/usr/bin` is not enough: Git also reads its system
  configuration from the developer directory.
- **Dependency installation works, with real egress control.** Seatbelt cannot
  restrict an outbound connection to a host, only to a port, so
  `runtime/src/mcp/commands-registry-proxy.ts` runs a trusted loopback proxy
  that serves package metadata and tarballs for one approved registry, refuses
  every other path (including npm's audit and ping endpoints), forwards no
  credentials, and rewrites the metadata's tarball URLs back to itself. The
  confined command may open exactly that one loopback port and nothing else.
  pnpm uses the project's native store configuration rather than a Commands-only
  `store-dir` override. AutoDev declares `storeDir: .pnpm-store` in its
  `pnpm-workspace.yaml` and ignores the generated store. Terminal, CI and Commands
  installs therefore use the same checkout-local store. Other pnpm projects that
  need the same interoperability should declare a checkout-local store as well;
  the sandbox's private XDG data home provides an isolated fallback otherwise.
  The host's global store is not granted to confined commands. Existing trees
  linked to another store need one full native install to migrate before filtered
  installs. Do not run terminal and Commands installs simultaneously against the
  same checkout: the Commands workspace lease serializes Commands operations,
  not arbitrary host processes.

    The `autodev` and `pnpm-node` install commands expose a validated optional
    `workspaces` selector: pnpm installs the selected package directories and their
    transitive workspace dependencies, while a call without a selector retains the
    full-workspace install. Explicit installs disable pnpm's optimistic repeat
    shortcut so the real layout is checked. Validation uses `verifyDepsBeforeRun:
error` rather than implicitly installing dependencies. The broker marks an
    installation incomplete in private workspace-specific state before starting it
    under the exclusive lease; failure or interruption leaves the marker in place.
    The marker is recovery state, not a command admission restriction. All
    commands, including builds, formatting, lint fixes and filtered installs,
    remain available under their normal authorization and lease rules. Native
    pnpm verification rejects stale manifest or lockfile state; missing files
    needed by a command surface through its actual execution result. Neither
    successful checks nor successful filtered retries clear a pre-existing
    marker, since they cannot certify the whole dependency tree. A full
    `install_dependencies({})` after an incomplete install enables pnpm's
    native force mode and clears the marker on success. Ordinary filtered
    installs do not force a workspace-wide repair. The selector does not grant
    control over package proxies or stores belonging to another workspace.

- **Local IPC is an explicitly approved command capability, separate from
  workspace effects.** A non-Git validation or workspace mutation command
  that declares `allowsLocalListening` may bind, accept and connect on
  loopback TCP and on Unix sockets inside its own per-execution scratch.
  The AutoDev profile declares it on `test` for real HTTP, MCP and socket
  servers and on `build` for Turbopack worker IPC. Build remains an exclusive
  workspace mutation; the entitlement does not grant coalescing, read-only
  admission, package-registry access or a host-install capability. There is
  no route off the host, no Unix socket outside scratch (including in the
  workspace), and no Mach or other host IPC. Seatbelt restricts loopback
  only by port and `localhost:*` is the narrowest rule that parses, so
  services reachable on host loopback must authenticate callers. Git,
  dependency installs and host installs cannot declare this capability.
  The new catalogue revision requires installed production-build
  qualification.
- **The suite splits into a confined lane and a host lane.** `pnpm test`
  (what `commands__test` runs) skips every test whose name starts with
  `[host] `, and `pnpm run test:host` runs exactly those. A host test needs
  something no confined command may have: a nested Seatbelt profile (the
  tests proving the generated profile really confines, and everything that
  runs a command through the supervisor), the setuid `/bin/ps` that process
  start identity reads, the Keychain, the host's Python, `uv`, Chromium or
  Xcode toolchain, the network, or the operator's own checkout files. The
  host lane is not a Commands command: it runs repository code unconfined,
  so it belongs to the operator and CI (`gates.yml` runs both lanes), never
  to an agent. Tag a test `[host] ` only for one of those reasons; anything
  else a confined run trips over is a fixture bug to fix.
- **Browser checks and script authority.** A workspace manifest declares a script's name, arguments and workspace effects, not additional network or host-executable entitlements. It cannot declare `allowsLocalListening`, and the generic `run_script` runner does not pass a blanket local IPC capability to its synthesized script definitions. A fixed command in the trusted installed catalogue may declare local IPC for its specific reviewed argv, role grant and workspace eligibility; that is distinct from a manifest declaration. Chrome/WebGL qualification still needs the supported host browser, local DevTools IPC and browser/GPU operating-system facilities beyond that entitlement. Repository-owned checks that launch Chrome belong to the authorized native host or browser-enabled CI lane; keep their native package scripts but omit them from the confined workspace script manifest. For example, a `test:single` offline-page smoke test can fail at `listen EPERM 127.0.0.1` while reserving its DevTools port before reaching Chrome at all. That is an execution-authority failure, not a GPU or application result. Do not relabel such checks as a different command, grant the generic runner host-wide loopback access, or use host install as a browser-validation escape hatch.
- `runtime/src/mcp/commands-server.ts` registers one native SDK task tool per
  approved command. The effective tool set is the intersection of the
  approved catalogue, the canonical role contract
  (`mcpTools.commands`) and the workspace's eligibility. The SDK's session
  binding is preserved on every store operation, so a task created in one
  session is not found by another **when the SDK sessions are distinct**.
  This does not prove isolation across frontend conversations pooled into one
  backend transport. A grant is rechecked before lifecycle operations and
  every 250 ms while an invocation is active. Once revocation is observed,
  that server's grant cannot recover; active invocations are aborted and
  revoked results are not served. Cancellation and lease release wait for
  subprocess settlement; detached descendant cleanup still requires host
  qualification. The task store is durable
  (`runtime/src/mcp/command-task-store.ts`), so an interrupted command is
  reconciled as failed rather than lost.
- `runtime/src/mcp/commands-main.ts` is the stdio entry point. It resolves the
  role and workspace from the trusted launcher's arguments or environment,
  refuses to start when the installed catalogue resolves **inside** the
  authorized workspace (an agent that can edit its own authority is not a
  trusted authority), provisions private scratch, cache and task-record roots
  outside the workspace, and takes a
  workspace-wide exclusive lease so two sessions cannot race over the same
  build outputs. The lease records its holder, command/supervisor root, OS
  start identities (`holder-start`, `command-start`) for PID-reuse verification,
  and explicit settlement. Reclaim requires verified settlement and dead
  holder/root (including late `supervised-settled=1` written by an independent
  `command-supervisor`, which `CommandScheduler` reconciles automatically);
  unsettled uncertainty fails closed even if the root has exited. An operator
  can inspect and release a lease with `autodev lease list`,
  `autodev lease release`, and the `get-recovery-diagnostics` operation. The approved
  catalogue read refuses final-file symlinks, multiple hard links, and
  non-owner/group-or-other-writable files. The parent directory and installed
  Runtime still require an independently protected trust boundary.
- Integration: `runtime/src/mcp/launcher.ts` serves the backend,
  `runtime/src/mcp/chatgpt-filesystem-sandbox.ts` gives it its own gateway
  confinement, `.rulesync/mcp.jsonc` declares it once for both the portable
  and the Codex projection, and the `orchestrator`, `worker` and `validator`
  role subagents (`.rulesync/subagents/`) grant it. `config/execution-contract.json`
  is regenerated from those role subagents by the canonical renderer. The orchestrator and worker hold
  `install_dependencies`, `typecheck`, `test`, `lint`, `lint_fix`,
  `format_check`, `format_fix`, `build`, `knip`, `duplicates` and the Git
  catalogue: `git_status`, `git_diff`, `git_log`, `git_show`, `git_blame`,
  `git_ls_files`, `git_branches`, `git_head`, `git_merge_base`, `git_add`,
  `git_unstage` and `git_commit` (one canonical command per operation; see
  [§4](#4-declarative-catalogue-and-tool-interface)). The jscpd scans are validation operations using
  fixed project scripts, with no automatic code changes or threshold gate.
  Both direct and scoped scans write their JSON reports under the workspace
  `tmp/` directory. The approved AutoDev profile treats it as generated scratch:
  validation commands can read and write it, but ordinary input revisions omit
  it. Standard checks must not consume it as a source directory. An explicit
  path selection naming a generated output or a descendant includes that
  output in the input revision for that call. Private Runtime scratch and cache boundaries,
  credential denies and other isolated paths are unchanged.
  The Commands MCP invokes the same `pnpm run knip` and `pnpm run knip:production`
  scripts as the workspace, forwarding workspace filters after `--`. Knip
  reports dead-code candidates without auto-deletion and retains normal exit
  status (findings can produce a nonzero exit). The validator holds validation and
  Git inspection tools, but no staging, unstaging, commits, dependency
  installation, lint fixes, formatting fixes or build outputs. Formatting
  deliberately invokes the project's write-mode `pnpm run format` script;
  no format-check MCP tool is needed. This does not remove any existing
  CI formatting checks. Build invokes the project's fixed `pnpm run build`
  script where defined, not arbitrary package scripts. Selective unstaging
  is index-only via `restore --staged` against HEAD, not worktree restoration.
  Paths are literal pathspecs after `--`; revision input follows
  `--end-of-options`. Git history is bounded and external diff/text conversion
  is disabled. Git subprocesses disable host fsmonitor via a process-local
  config override without changing repository settings. The expanded catalogue
  is a proposal until its exact revision is explicitly approved and installed.
  `git_push` is granted only to the orchestrator. The broker accepts one
  explicit branch (in a workspace whose catalogue entry says
  `"delivery": "github-pr"`, only an `autodev/<name>` one) and forwards Git's receive-pack exchange through a per-run
  loopback proxy pinned to the canonical `owner/repository` identity; workspace
  Git configuration is checked only as a refusal condition. `git_fetch` uses the
  same proxy with Git's read-only upload-pack service, which cannot publish, and
  moves only `refs/remotes/origin/<branch>`. `git_start_branch`, `git_switch` and
  `git_fast_forward` move the shared checkout without network access; these four
  are also granted only to the orchestrator. The GitHub token
  remains in the trusted broker. The capability still requires the exact
  catalogue revision to be explicitly approved and installed. No role holds
  `git reset`, `git config`, `git rebase` or `git clean`, and no read-only role
  holds a command at all.
- `runtime/tests/commands-github.test.ts` runs the actual Git client against
  a temporary local `git http-backend` repository through the same proxy path. It
  verifies a fetch that moves only the remote-tracking branch, a branch taken from
  its start back to the updated base branch in the real sandbox, one same-branch update, local-only upstream credentials,
  rejected deletes and multiple refs, credential-helper and hook suppression,
  authentication failure, non-fast-forward rejection and cancellation. It makes
  no live GitHub request; deployment and live remote acceptance remain open.
- `runtime/tests/command-workspace-lease.test.ts` covers the workspace lease:
  that it is exclusive across sessions and released on completion, that it is
  never taken over on the basis of its age, that it is taken over only with
  recorded settlement and dead holder/root, that a lease whose command is
  still running, whose command was never recorded, or whose record cannot be
  read is never taken over, that a replaced run directory is never used, and
  that the operator sees each lease's state and releases only what is
  provable.
- `runtime/tests/commands-mcp.test.ts` covers catalogue strictness, parameter
  validation and literal substitution, role grants and denials, workspace
  eligibility, the protected-catalogue rule, revocation,
  the network and credential profile, trusted executable resolution, the
  registry proxy's path classification and URL rewriting, and -- as real
  macOS confinement tests -- literal argument handling, denial of writes
  outside the workspace, denial of `.env` reads, refusal to follow a symlink
  out of the workspace, timeout, cancellation, output truncation and the
  privacy of the scratch and cache roots. A positive control asserts that the
  host's `sandbox-exec` really confines, so the negative tests are not
  vacuous.
- `runtime/tests/commands-mcp-integration.test.ts` starts the real server over
  MCP stdio and drives it as a client would: tool discovery matches the
  role's grant exactly, a narrower role sees only its own commands, a
  read-only role is refused the surface entirely, the server refuses to start
  when the approved catalogue resolves inside the workspace, the native task
  lifecycle creates, polls, lists and yields a result for an augmented call,
  output is bounded with the observed exit status, the private roots are
  owner-only, and a commit made through the surface carries the agent's own
  identity in the commit itself.

### Parallel review checkpoint (2026-11-25)

Additional source changes in the command subsystem correct discovery readiness
to report only successfully registered tools, use conservative mutation hints
for repository-controlled validation scripts, add bounded active revocation
checks, close the stdio backend and its registry proxy on graceful shutdown,
and remove time-only lease takeover. The registry proxy accepts scoped npm
package paths, rejects query strings, request bodies and redirects, bounds
active requests and response sizes, and streams tarballs instead of buffering
them. New regression fixtures cover these boundaries; these changes have not
been run through the local test suite or installed gateway. Production nested sandbox/registry egress,
cross-conversation task ownership, durable recovery, and detached descendant
cleanup remain open.

A second parallel pass uses the catalogue's Zod input schema for both
SDK discovery and literal argv validation, bounds catalogue size and
parameter count, and resolves only executables relevant to the admitted
role/workspace. Command workspace keys now use physical paths; the
admission callback also checks the original directory identity, revoking
a scope when its physical root is replaced. This closes alias-key
duplication, not all overlapping-workspace or path-replacement races.
Dependency installation requires an exact root HTTP IPv4-loopback registry
proxy endpoint. The package manager is configured with the fixed registry
identity `http://registry.autodev.invalid/` and reaches it through that
endpoint as its HTTP proxy; the proxy serves only absolute-form requests
for that identity and rewrites tarball URLs to it. pnpm keys its metadata
cache by registry URL, so when the proxy's per-start port was the registry
URL each start cached a full copy of every packument (55 copies, about
13 GB, in one workspace's command cache on 2026-12-19) and none was reused.
Ordinary request cancellation propagates through the native SDK
request signal to the existing process abort controller.

Command execution spans reuse the MCP telemetry initializer and OTLP
configuration, with the producer identity `autodev-commands-mcp`.
They record one internal `command.execute` span per attempted invocation
with bounded command identity, execution class, duration, observed exit
code, terminal outcome and truncation, without a second MCP tool-call
observation or arguments/output/error-message export. The backend does
not broaden sandbox network access for telemetry; an allowed collector
path, actual export, correlation and Console observations need production
qualification. There is no admission queue in this implementation; do not
fabricate queue-time observations. Regression fixtures are written but
not executed in this pass.

A third parallel pass tightens the native task store's transport-session
binding. The SDK treats an omitted session identifier as a wildcard; the
backend now normalizes omitted and explicit identifiers to disjoint,
nonempty keys for every store operation, including result writes and
cancellation. Shutdown callers share one settlement promise, and a grant
is rechecked after asynchronous task creation before any command starts.
Stored tool results use the SDK's own schema instead of a handwritten cast.
This does not authenticate frontend conversations multiplexed onto one
stdio transport.

The scratch/cache directory creation logic is shared and refuses invalid
workspace keys, redirected directories and non-private permissions.
Catalogue reads are bounded to 1 MiB, including concurrent growth. The
command sandbox's broad Runtime-state deny now excludes precisely the
admitted scratch and cache roots, without relaxing credential denies or
granting sibling state access. The macOS fixture exercises this actual
layout; execution under the host Seatbelt remains to be verified.

The registry proxy now rewrites only package metadata's `dist.tarball`
fields (including version records) whose URL has the exact approved
registry origin and allowed tarball path, to the registry identity. Other metadata is preserved.
Caller header values are not forwarded, malformed JSON is rejected, and
listener connections, header/request timeouts and response inactivity
are bounded. This does not qualify the outer gateway network policy or
eliminate the inherent outbound package-name request channel.

All changes in this pass have source regression fixtures, not executed
host test evidence. No additional dependency or service was introduced.

### Shared path and approval consistency (source review)

Command execution and catalogue admission now reuse Data's existing lexical path containment helper; physical resolution remains with the callers. Installer approval status uses the same bounded protected-catalogue reader and Zod validation as the Commands backend, rather than treating matching digests alone as readiness. Both reject a redirected config directory; explicit approval refuses a symlinked destination before invoking the existing atomic-write dependency. This assumes the installed parent is independently protected against concurrent untrusted writes, and is not a substitute for that trust boundary. New regression fixtures cover approval status, redirected destinations and symmetric overlap. Tests and installed acceptance remain pending.

### Executable availability and PATH consistency (source review)

The command resolver now uses the catalogue's Zod executable-name schema and
omits missing or invalid executable files without blocking independent tools.
The server reports unavailable eligible command IDs on stderr and does not
start a registry listener for a dependency-install definition whose executable
is unavailable. An admitted Runtime Node directory precedes workspace tool
shims in the confined PATH; OS binaries also precede workspace shims. No
additional filesystem roots, dependencies or fallback executables are granted.
Regression fixtures cover partial executable availability, invalid dot names,
scope resolution and PATH precedence. Local execution remains pending.

**One toolchain for every execution path (2026-12-04).** An XACPX validator
failed `pnpm` with exit 127 while Commands ran it successfully. Commands found
pnpm through the pnpm home, whereas ACP executors received only the Runtime's
Node directory in front of the launchd PATH, which has no pnpm. Both now
resolve the same pair through `shared/managed-toolchain`: Commands resolves
`node` to the Runtime's Node and `pnpm`/`pnpx` to the pnpm home, and every
agent executor (ACP profiles, provider CLIs, CLI version probes, playtest
decisions) leads PATH with a content-addressed directory that links exactly
those three tools. `runtimeNodePath` is removed. `install-check` and the MCP
gateway's startup preflight (`platform/toolchain-preflight.ts`) report a
missing or mismatched executable with its supported fix. No npm, NVM,
Corepack or provider-specific fallback exists.

Workspace-wide admission still needs to converge on one trusted state root:
`autodevRunDirectory()` can use `CODEX_HOME` in gateway launches and
`AUTODEV_HOME` in managed launches. Independent locks in those homes do not
prove cross-provider exclusivity. Resolve this with shared gateway ownership,
not a second locking mechanism.

### Command state admission (source review)

The resolved command scope now owns the physical run-directory path used
for its workspace lease, scratch and cache; startup no longer accepts a
second independent run-directory argument. One directory-validation helper
checks ownership, type and write permissions. The physical run path is
checked for workspace overlap before provisioning, including aliases of
existing ancestors. Symlinked run-directory leaves are rejected, and the
admitted run, scratch and cache identities are checked during authorization.
Lease acquisition and release refuse a replaced run directory. The checks
assume trusted installed parent directories; they are not a race-free
replacement for OS confinement. Regression fixtures cover redirected
roots, writable state, replaced run/scratch directories and physical
workspace overlap. Local test execution remains pending. The shared
gateway cutover still must establish one state home across all providers.

### Acceptance audit (2026-11-26)

Every requirement and acceptance criterion in sections 4-12 was checked
against the source and by executing the suites, not by reading earlier status
notes. Command (from `runtime/`):

```sh
pnpm exec node --import ./tests/support/isolate-autodev-state.ts --test \
  tests/commands-mcp.test.ts tests/commands-mcp-integration.test.ts \
  tests/command-task-store.test.ts tests/command-process-tree.test.ts \
  tests/command-network-boundary.test.ts tests/control-api-commands-approval.test.ts \
  tests/backend-pool-tasks.test.ts
```

Result: 75 tests, 75 pass, 0 skipped, on macOS with the real `sandbox-exec`.
Also run: `tests/platform/command-catalogue-install.test.ts`,
`runtime/tests/execution-contract-render.test.ts` (2 pass), and
`node runtime/src/cli/autodev.ts render contract --output config/execution-contract.json --check`
(no drift; orchestrator and worker hold the eight commands, validator holds
`typecheck`, `test`, `git_status`, `git_diff`; no read-only role holds any).
`tsc --noEmit` reports no errors in the Commands files. Test names below are
the evidence.

#### Fixed by this audit

| Criterion                                                                                                                        | Gap found                                                                                                                                                                                         | Fix and evidence                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Valid/invalid catalogue, **duplicate names** -> actionable rejection                                                             | `JSON.parse` silently kept the last of two equal keys in both the backend's approved-catalogue read and the installer's approval read, so a reviewed definition could differ from the granted one | `parseCommandCatalogueText` rejects any key declared twice in one object (`DUPLICATE_CATALOGUE_KEY`), used by `commands-main.ts` and `command-catalogue-install.ts`. Tests: "a catalogue that declares one key twice is rejected, not silently resolved", "an installed catalogue that declares a key twice grants nothing", "a checkout catalogue that declares a command twice is never installed" |
| Exit codes and **startup failure** -> truthful distinct outcomes; missing executables distinguishable from infrastructure errors | An executable that vanished after admission was reported as a generic `infrastructure_error`                                                                                                      | `prepareCommand` raises `CommandExecutableUnavailableError`; the result is `startup_failure` with `exitCode: null`. Test: "an approved executable that disappeared is a startup failure, not a command that ran"                                                                                                                                                                                     |
| Native task status semantics                                                                                                     | A non-succeeded command made a `failed` task whose result did not set `isError`, so the result and the task disagreed                                                                             | Non-succeeded results carry `isError: true`. Test: "a command that fails is a failed task, and never a completed one"                                                                                                                                                                                                                                                                                |
| Excess output/expired retention -> bounded storage, **secure cleanup**                                                           | A backend that died between writing and renaming a record left a `.tmp` file holding a result body forever                                                                                        | Reconciliation removes temporary records whose writer process is gone and keeps a live writer's. Test: "a partial record a dead backend left behind is removed, a live writer's is kept"                                                                                                                                                                                                             |
| Access **host IPC** -> denied                                                                                                    | Only asserted on the profile text                                                                                                                                                                 | Real-OS test with a positive control: "a confined command cannot reach a host IPC service" (`notifyutil` answers on the host and fails under the profile; adding `(allow mach-lookup)` makes it answer, so the test can go red)                                                                                                                                                                      |

#### Verified

| Criterion                                                                    | Evidence (test names)                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Registration/discovery: only effective named definitions                     | "a client discovers exactly the commands its role holds, and runs one"; "a role with a narrower grant sees only its own commands"; "registered commands match discovery, ..."; "a command may be restricted to the workspaces it names"                                                                                                                         |
| Extra input, executable, argv, cwd, env overrides rejected before subprocess | "parameters are validated, substituted literally, and never interpolated"; "the catalogue is strict, and a parameter is only ever a whole argument"                                                                                                                                                                                                             |
| Trusted executable resolution; PATH/workspace shadowing denied               | "trusted executables never resolve out of the workspace"; "the confined PATH prefers an admitted Runtime Node over workspace shims"                                                                                                                                                                                                                             |
| Shell interpolation                                                          | "a confined command keeps literal arguments, ..."                                                                                                                                                                                                                                                                                                               |
| Output bounds                                                                | "output beyond the bound is reported as truncated ..."; "a command's output is bounded and its exit status is the observed one"                                                                                                                                                                                                                                 |
| Deadline and cancellation                                                    | "a command that outlives its deadline is stopped and reported as timed out"; "a cancelled command is stopped and reported as cancelled"; "registered commands match discovery, and request cancellation and revocation stop execution"                                                                                                                          |
| Env filtering                                                                | "a command's environment carries no operator credentials and no host paths"; "a confined command cannot read the operator's Git configuration"                                                                                                                                                                                                                  |
| Concurrent requests: workspace serialization                                 | "a workspace lease is exclusive across sessions and released on completion"; "an old lease is not proof that its command stopped"; "a settled lease whose holder and command are both gone is taken over"; "a lease whose command is still running is never taken over". Busy admission is rejected, not queued (no queue exists, so no queue time is observed) |
| Configuration drift                                                          | execution-contract `--check` above; "the installed catalogue is a valid, generic catalogue"; approval suite                                                                                                                                                                                                                                                     |
| Unlisted command, unknown role, read-only role                               | "a read-only role is refused the command surface entirely"; "a role's grant decides the effective command set, ..."                                                                                                                                                                                                                                             |
| Traversal and symlink escape                                                 | "a symlink in the workspace cannot be used to reach outside it"; "the admitted command workspace cannot be redirected after scope resolution"; "workspace keys are physical, ..."                                                                                                                                                                               |
| Replace executable or edit effective policy; no self-escalation              | "replacing the approved catalogue revokes the grant"; "approved catalogue reads reject symlinks, shared hard links and writable modes"; "the server refuses to start when the approved catalogue is inside the workspace"; "an agent's edit to the checkout catalogue is not approved by a reinstall"                                                           |
| Workspace is AutoDev's own checkout                                          | "a command in AutoDev's own checkout cannot change the effective policy"                                                                                                                                                                                                                                                                                        |
| Read secrets, write outside workspace                                        | "a confined command keeps literal arguments, cannot write outside the workspace and cannot read secrets"; "confined commands can use private Runtime roots without reading sibling Runtime state"                                                                                                                                                               |
| Unauthorized network                                                         | "a confined command reaches the registry proxy's port and nothing else"; "only a dependency install may reach the network, and only the registry proxy"                                                                                                                                                                                                         |
| Scoped GitHub push                                                           | "a broker-owned GitHub proxy pushes only one explicit branch through a local Git HTTP fixture"; "GitHub push policy rejects unsupported remotes and malformed catalogue branches"; "cancelling a scoped GitHub proxy aborts its upstream request". The fixture uses a local bare repository and has no live remote effect.                                      |
| Descendant escape and detached descendants                                   | the four `command-process-tree` tests                                                                                                                                                                                                                                                                                                                           |
| Shared cache cross-contamination                                             | "two workspaces never share a writable cache"                                                                                                                                                                                                                                                                                                                   |
| Revoked or forged grant                                                      | "a command whose grant ends mid-flight is failed, not left running"; "the task store refuses every operation once the grant is revoked"                                                                                                                                                                                                                         |
| List/read/result/cancel another session's task                               | Backend: "the task store isolates explicit and absent transport sessions". Gateway pool: "a task is visible only to the session or conversation that created it"                                                                                                                                                                                                |
| Sandbox available and really confining                                       | "the host's sandbox tooling really confines, so the negative tests mean something"                                                                                                                                                                                                                                                                              |
| Short command; long command as native task                                   | "the native task lifecycle is available to a client that drives it"; a client that requests progress receives bounded live output updates, then a terminal task result with nonempty content and matching structured status; hosted command results with structured status are given a text result when an upstream omits content                               |
| Pool reaping, idle and session timeouts                                      | "native task handles retain their backend past idle and unrelated RPC timeout"; "a retained task prevents conversation eviction until its retention expires"; "a native terminal status notification releases retention without a client poll"                                                                                                                  |
| Crash/restart: no false completion or replay                                 | "a task whose backend ended is failed, never completed, and is not replayed"; "a finished task keeps its result ..."; "a live backend's task is not reconciled by a sibling backend"; "a command that is still running when the backend closes is failed, never completed"                                                                                      |
| Duplicate/uncertain submission                                               | "an uncertain task creation is not treated as idle or safe to retry"; no automatic retry exists in the backend                                                                                                                                                                                                                                                  |
| Bounded retention                                                            | "the task store is bounded by count and by retention"; "the task store's records are private to their scope"                                                                                                                                                                                                                                                    |
| Commit attribution (temporary repository)                                    | "a commit made through the command surface is attributed to the agent"                                                                                                                                                                                                                                                                                          |
| Execution spans without content                                              | "command execution spans reuse the MCP tracer without double-counting or leaking command content"                                                                                                                                                                                                                                                               |
| Approval state on `get-mcp-catalog`                                          | the four `control-api-commands-approval` tests                                                                                                                                                                                                                                                                                                                  |

#### Blocked

| Criterion                                                                                                                                                           | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway and provider acceptance (ChatGPT ingress, Codex, Claude, Antigravity, MiniMax Code, Copilot, OpenCLI ChatGPT/Gemini); concrete ChatGPT development scenario | Needs an installed deployment: the installer restarts launchd services and reconnects live sessions. Not done here by constraint                                                                                                                                                                                                                                                                                                      |
| Live GitHub push and catalogue rollout                                                                                                                              | The implementation is exercised against a local Git HTTP backend only. No live GitHub credentials or remote effects were used; the catalogue revision still needs installation before live acceptance.                                                                                                                                                                                                                                |
| Native task negotiation through Supergateway, tunnel and real clients; client disconnect/reconnect over the live gateway                                            | Same: requires the installed gateway. The pool and backend behaviour is proven in source tests only                                                                                                                                                                                                                                                                                                                                   |
| Metrics (counts, latency, active work, denials, cleanup)                                                                                                            | Implemented in `runtime/src/mcp/mcp-telemetry.ts` (`autodev.command.executions`, `autodev.command.duration`, `autodev.command.active`, `autodev.command.denials`, `autodev.command.cleanups` plus `autodev.mcp.tool_calls` and `autodev.mcp.tool_call.duration`) with bounded dimensions and in-memory metric reader regression coverage; live collector reachability from the confined backend remains an installed-acceptance check |
| Installer reconciliation, rollback, health and Console MCP management live                                                                                          | Installed-state evidence; the source surfaces are tested (approval suite, `get-mcp-catalog` publication)                                                                                                                                                                                                                                                                                                                              |
| Mount escape                                                                                                                                                        | Not testable without privileged mount creation; covered only by physical-path canonicalization and the default-deny profile                                                                                                                                                                                                                                                                                                           |
| `sandbox-exec` exec failure after admission                                                                                                                         | `sandbox-exec` exits 71 when it cannot exec the approved executable, which a command can also exit with, so a failure in the microseconds between `prepareCommand`'s check and the exec is reported as `failed` with exit 71 rather than `startup_failure`                                                                                                                                                                            |
| Retention limit shared across sessions                                                                                                                              | The 32-task bound is per role/workspace scope, not per session, so one session can fill it and make another's submission fail with "retention limit reached" until records expire. Fails closed; fairness needs per-conversation identity the backend does not receive (the pool owns it)                                                                                                                                             |
| Hostile registry body; detached descendant whose parent exits between sweeps; one state home across providers                                                       | Residuals already recorded in section 13 and "Command state admission"                                                                                                                                                                                                                                                                                                                                                                |

### What is still open

- **GitHub push deployment and live acceptance.** The transport, role grant and catalogue proposal are covered by the local bare-repository fixture. No live push was attempted. The live catalogue is the installed copy, so the changed revision must be installed before testing a real GitHub target and its runtime secret.
- **Deployment (live, 2026-11-26).** Installed with the approved catalogue
  (`sha256:c347aad9…`, the checkout's revision) and exercised through the
  installed gateway from an unregistered temporary repository, by a client
  launching `run-autodev-mcp.sh commands`: discovery lists the eight
  commands with task support; `git_status`, `install_dependencies` (through
  the registry proxy into the workspace's isolated pnpm store), `test`,
  `git_stage`, `git_diff` and `git_commit` succeed; `typecheck` reports the
  script's real exit (3) as a failed result; a task-augmented `test` call
  completes through the native task lifecycle; and the commit is attributed
  to the agent identity. Workspace code run by `test` was refused (EPERM) the
  gateway's `local.key` and `admission.key`, writes to the approved catalogue
  and the installed Runtime, `~/.ssh`, and outbound network, and its
  environment carried no credentials. The first live run found that no
  command could run at all: the gateway wrapped the server in a Seatbelt
  profile, and macOS refuses `sandbox_apply` inside any restrictive profile
  (exit 71), so the server is now a trusted broker launched without one, with
  each command under its own mandatory profile (see section 6;
  `commands-mcp-integration.test.ts` launches the server exactly as the
  gateway does). The ChatGPT ingress surface (`/orchestrator/mcp`, with the
  tunnel's key and a conversation identity) lists the eight `commands__*`
  tools and runs `git_status` in the gateway workspace. Still open: a run
  from a real ChatGPT conversation and the other providers' live runs.
- **Task durability.** The SDK's in-memory store is no longer used.
  `runtime/src/mcp/command-task-store.ts` implements the SDK's own `TaskStore`
  extension point over the Runtime's private run directory
  (`<Runtime home>/run/command-tasks/<role>-<workspace>`), one atomically
  replaced record per task. A task that was still running when its backend
  ended is reconciled as **failed**, with the reason, and is never reported
  as completed and never replayed; a task that had already finished keeps
  its result, so a client that reconnects can still collect it. Records are
  bound to the session that created them, bounded by count and by retention,
  and the directory is private to the scope. The interruption is proven through
  the real confined executor: a backend that closes with a command still
  running, and a grant that ends mid-flight, both leave a task that reads back
  as failed with an unknown outcome rather than as completed. What is still
  open is the installed evidence: no deployed Runtime has been restarted under a
  running command yet.
- **Console and Control API surfaces.** The approval state of the catalogue
  each Runtime home serves is published on the Commands backend's own MCP
  entry in `get-mcp-catalog` -- `approved`, `pending`, `unavailable` or
  `unknown`, with both digests -- and the Console's MCP detail renders it per
  home. The remaining states are carried by the existing reads: the
  declaration by `get-mcp-catalog`, the applied projection by
  `get-mcp-applied`, and the Runtime's observations by
  `get-mcp-runtime`. What is still open is the live evidence: the
  surfaces exist and are exercised by tests, but no installed deployment has
  published them yet.
- **Telemetry.** Source-owned execution spans now use the existing
  OpenTelemetry pipeline. Installed collector reachability, actual export,
  correlation with gateway observations, bounded metrics and Console
  consumption are not yet verified. The backend rejects busy admission
  rather than queueing it; queue latency is not observed.
- **Cross-workspace trust.** The approved catalogue is protected by being
  outside every workspace and by the refusal to start when it is not. That is
  enforced, and the case where the workspace _is_ AutoDev's own checkout is
  designed for explicitly (see "The workspace is AutoDev's own source
  checkout" in section 13). What remains is that this is a property of the
  deployment layout rather than a cryptographic binding of the executable
  resolution to a reviewed revision.

## 3. Dependency and protocol qualification

Inspect the actual manifests, lockfile, installed declarations and source before implementing; do not assume a newer upstream release's behavior. The investigated checkout declared `@modelcontextprotocol/sdk` ^1.32.2, `execa` 10.2.1, `zod` ^4.6.7 and `supergateway` 4.3.1. OpenTelemetry and Rulesync are already present. These observations are not additional version pins.

Primary reference points:

- [Official MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- [MCP Tasks extension](https://modelcontextprotocol.github.io/ext-tasks/typescript/)
- [Execa](https://github.com/sindresorhus/execa)
- [Supergateway](https://github.com/supercorp-ai/supergateway)
- [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP) and its [security guidance](https://github.com/wonderwhy-er/DesktopCommanderMCP/security)

Source observations during planning:

- Installed SDK declarations expose experimental `server.experimental.tasks.registerToolTask` and in-memory task-store/message-queue implementations. These do not establish production durability or actual client compatibility.
- `runtime/src/mcp/chatgpt-backend-pool.ts`, which now serves every gateway member, recognizes tasks/get, tasks/list, tasks/result and tasks/cancel. Forwarding methods alone is not proof of negotiation, ownership, cancellation or correct lifetime.
- Existing filter deadlines were 60 seconds for tools/call and 15 seconds for other requests; external gateway session timeout defaults to 60 seconds. Inspect the effective backend idle/transport/tunnel deadlines before implementing. Do not duplicate them as new configuration.
- The existing macOS filesystem sandbox permits a narrow Node execution environment, not arbitrary pnpm descendants. It must be evaluated and adapted rather than assumed to confine a command service.
- Conversation-specific authorization for shared external MCP sessions remains an existing integration concern. A static coordinator ID, browser conversation ID, opaque task ID or unverified request metadata is not sufficient authority.

Verify Node and native dependency compatibility, supported protocol versions, task capabilities, Execa API options and termination behavior, licensing and release/security posture. Prefer existing public APIs. If a capability gap needs a new dependency, qualify it under the canonical dependency policy before adopting it.

## 4. Declarative catalogue and tool interface

Design one validated command catalogue. Its exact location, serialization format and schema are implementation decisions; reuse existing configuration and revision/reconciliation machinery rather than introducing a competing authority. Each definition identifies a tool, description, fixed executable and argv, maximum runtime, execution class, workspace constraints and concurrency policy. Environment and network permissions are server-owned, not model-supplied.

Illustrative YAML (not currently supported configuration):

```yaml
version: 1
commands:
    install_dependencies:
        description: Install dependencies and regenerate the lockfile.
        executable: pnpm
        args: ["install", "--no-frozen-lockfile"]
        timeoutMs: 600000
        executionClass: dependency_install
        concurrency: exclusive
    typecheck:
        description: Run project type checking.
        executable: pnpm
        args: ["run", "typecheck"]
        timeoutMs: 300000
        executionClass: validation
        concurrency: exclusive
    test:
        description: Run the regression suite.
        executable: pnpm
        args: ["test"]
        timeoutMs: 900000
        executionClass: validation
        concurrency: exclusive
    lint_fix:
        description: Apply automated lint corrections.
        executable: pnpm
        args: ["run", "lint:fix"]
        timeoutMs: 300000
        executionClass: workspace_mutation
        concurrency: exclusive
```

Calibrate these provisional maximum durations using observed runs. They are not a mandate to weaken test performance thresholds. Configuration must be generic enough to express e.g. uv run pytest, cargo check --workspace or make build without changing server code. Project-declared scripts are untrusted candidates, not automatic grants.

Project scripts remain single-sourced; the command definition references the task instead of copying its body. A change to a task's implementation should not require a corresponding content edit to tests or prompts. Authorization of the invocation does not imply that any modified script is safe; confinement is mandatory.

Register each command through the SDK as an individually discoverable named MCP tool. Use the existing gateway namespace conventions. Each tool's input is a strict object generated from its declaration; extra input is rejected rather than ignored.

**One canonical command per operation, with shared typed selectors (2026-12-07).** Scoped variants are inputs of one command, never separate commands. A declaration may accept:

- `selectors.workspaces`: pnpm workspace packages, named by directory (`.` for the root package) or package name, read from the workspace's own `pnpm-workspace.yaml` (literal or `dir/*` patterns) and `package.json` files (size-capped, YAML aliases refused). `includeDependents` adds every transitive dependent package and the root aggregate.
- `selectors.paths`: workspace-relative files or directories, with the kinds the command accepts, whether they must exist, an item range, and `toWorkspaces` to resolve each path to the package that owns it instead of passing it.
- `parameters`: typed options, `string` (bounded, optional, enum or pattern, `forbidLeadingDash`) or `boolean`; `exactlyOneOf` names choices of which exactly one must be supplied.

`args` is a template: literal strings, a `{name}` placeholder for a required string option, `{ "each": "<selector or option>", "prefix"?: "--name=" }` for one element per value (selected paths may instead take the prefix `./`, which no tool reads as an option, so they need no preceding `--`), and `{ "when": [...], "equals"?, "args": [...], "otherwise"?: [...] }` for elements present only when an input is supplied (nesting depth 3). The catalogue refuses a template that places a caller value as a bare positional before an end-of-options `--` or with a prefix that is not `--name=`, so no value can ever become an option; a path that begins with `-` is therefore a legitimate literal name. A command's executable is Git exactly when its name starts with `git_`.

`runtime/src/mcp/command-invocation.ts` is the one resolver. It validates input against the declaration, normalizes each path lexically (`./a//b/` is `a/b`), refuses absolute, home-relative, backslashed, `.`/`..` and control-character paths, intermediate symbolic links, and final links that resolve outside the workspace, checks kind and existence where the command needs them, collapses duplicates and paths nested in another selected directory, resolves packages, and expands the template. An empty selector list, an unknown package or an unsupported workspace pattern is refused, never read as "everything", and errors never echo a caller value. The normalized selection is returned on the result as `selection` and, because the scheduler's execution identity hashes the resolved argv, equivalent selections coalesce and different ones never do.

A no-argument call keeps the command's whole-project default where one is meaningful. Commands whose default would be ambiguous or destructive have none: `git_add` and `git_unstage` take `paths` or `all: true` (exactly one), `git_blame` exactly one existing file, and `git_show`, `git_merge_base` and `git_commit` their required options.

| Command                                          | Selectors and options                                                                 | Scoped execution                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `test`                                           | `workspaces`, `paths` (test files or directories containing tests), `testNamePattern` | `pnpm run check:scoped -- test`                                 |
| `typecheck`                                      | `workspaces` (plus dependents and root), `paths` resolved to owning packages          | `check:scoped -- typecheck`                                     |
| `lint`, `lint_fix`, `format_check`, `format_fix` | `workspaces`, `paths`                                                                 | `check:scoped -- lint` / `lint:fix` / `format:check` / `format` |
| `build`                                          | `workspaces`                                                                          | `check:scoped -- build`                                         |
| `knip`                                           | `workspaces`, `production`                                                            | `check:scoped -- knip`                                          |
| `duplicates`                                     | `paths`, `similarity`                                                                 | `check:scoped -- duplicates`                                    |
| `git_status`, `git_log`, `git_ls_files`          | `paths` (literal pathspecs)                                                           |                                                                 |
| `git_diff`                                       | `paths`, `staged`, `format` (`patch`, `stat`, `name_only`, `name_status`)             |                                                                 |
| `git_show`                                       | `revision`, `paths`                                                                   |                                                                 |
| `git_blame`                                      | exactly one existing file                                                             |                                                                 |
| `git_add`, `git_unstage`                         | exactly one of `paths` or `all`                                                       |                                                                 |
| `git_push`, `git_fetch`, `git_switch`            | `branch`                                                                              |                                                                 |
| `git_start_branch`                               | `branch`, `start_point`                                                               |                                                                 |
| `git_fast_forward`                               | `revision`                                                                            |                                                                 |

`scripts/run-scoped-check.ts` (`pnpm run check:scoped`) is the zero-shell runner behind every scoped run. It resolves packages the same way, runs tests per package with the Runtime's state-isolation preload and the `[host] ` skip pattern, runs each package's own `typecheck`/`build` script (the root's `<check>:root` script when present), and keeps lint and format within the canonical source scope. The canonical `lint`, `lint:fix`, `format` and `format:check` scripts call the same runner. The server resolves workspace, executable, argv, environment and policy from trusted context. Do not expose a generic execute(command, args, cwd, env) tool, shell string, arbitrary stdin or PID manipulation.

Return structured results using native MCP structured content and task contracts where applicable. Example:

```json
{
    "commandId": "typecheck",
    "status": "failed",
    "exitCode": 2,
    "durationMs": 18432,
    "stdout": "...",
    "stderr": "...",
    "outputTruncated": false
}
```

Implemented statuses: `succeeded`, `failed` (observed nonzero exit), `timed_out`, `cancelled`, `output_limit`, `startup_failure` (the approved executable vanished after admission; no process ran and no exit status is claimed) and `infrastructure_error` (confinement or spawn failure, with a fixed message). Grant denials, busy workspaces and invalid parameters are refused before a task exists. A task whose backend ended mid-command is `failed` with an explicitly unknown outcome. Every non-succeeded result carries `isError: true` and its task is `failed`, so result and task status agree.

Specify schemas and status semantics consistently. An ordinary failed test is a completed command with a nonzero exit status, not a transport failure. Permission denials, missing executables and infrastructure errors are distinguishable. Do not claim an exit status that was not observed. Expose accurate tool annotations; validation commands are not intrinsically read-only or idempotent.

## 5. Process execution

Use Execa's public executable-and-argument-array interface, not a shell parser. Conceptual implementation:

```ts
const result = await execa(resolvedExecutable, definition.args, {
    cwd: authorizedWorkspace,
    shell: false,
    extendEnv: false,
    env: authorizedEnvironment,
    timeout: definition.timeoutMs,
    cancelSignal: signal,
    reject: false,
    maxBuffer: configuredOutputLimit
});
```

Verify option semantics against installed Execa. This example is not a sandbox or complete lifecycle implementation. Resolve the executable via the existing trusted toolchain resolver, not caller PATH or a workspace-controlled executable. Handle subprocess output with bounded streaming/buffering; truncation or termination must be explicit and avoid memory/disk exhaustion. Prefer dependency-provided cancellation and output facilities; only add integration logic where the existing APIs demonstrably require it.

Enforce a total runtime deadline including queueing where appropriate, a bounded execution/queue budget, sanitized child environment, approved cwd, reliable exit status and descendant-process cleanup. Serialize mutually interfering operations per workspace (installs, mutations, validation sharing build outputs); reuse existing concurrency facilities where applicable. Separate unrelated workspaces where safe. Replace the current reject-on-contention lease with the shared scheduler below; ordinary contention is not a denial.

### In-flight request coalescing and conflict-aware admission

The canonical target requires single-flight execution across all providers and
role surfaces. This section specifies the migration, not a claim that the
scheduler already exists. A command execution and a caller's task are
different objects: one sandboxed process may have multiple authorized
subscribers. Never cache a completed build/test as validation of future edits.

| Decision | Condition                                                                                                                               |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Execute  | Authorized; compatible resource capacity available; no equivalent in-flight execution                                                   |
| Join     | Authorized; explicitly shareable command; matching execution semantics, inputs and result access; execution still accepting subscribers |
| Queue    | Authorized; overlapping resources conflict or an existing execution validates older inputs                                              |
| Reject   | Authorization/confinement fails, state cannot be reconciled safely, unsupported required lifecycle or bounded admission limit exceeded  |

Policy belongs to the approved catalogue, not provider names or tool-call
arguments. Start conservatively:

| Operation                                                         | Sharing and resource policy                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Build, test, typecheck, lint, Knip, duplicate detection           | In-flight equivalent requests share; serialize conflicts over outputs, caches and test state until independently qualified                                                                                                                                                           |
| Install dependencies                                              | Share only after qualifying input/dependency/registry equivalence and effects; exclusive against incompatible work                                                                                                                                                                   |
| Git status, diff, log, show, blame and other qualified inspection | Bounded concurrent read-only execution, including during active or cleanup-uncertain writers; never acquire the mutation recovery guard. Seatbelt denies workspace/scratch/cache writes, optional Git locks are disabled, and results describe the live tree rather than a snapshot. |
| Format/lint fix, Git stage/unstage/commit                         | Never join by default; serialize writes; preserve caller identity and independent side effects                                                                                                                                                                                       |

Do not infer resource independence or read-only behavior from the existing
`validation` class. The current sandbox permits workspace/scratch/cache
writes for validation scripts. Same-name work with different inputs must
not join. Preserve canonical role grants and the exact approval digest;
catalogue policy changes require the normal operator review and approval.

#### Implementation discovery and ownership

The current implementation is split across scoped MCP processes, which
is why adding a Promise map to one Commands server cannot provide
cross-provider coalescing. Move execution admission and ownership into one
trusted Commands scheduling authority under the shared gateway service.
Keep the existing named MCP tools and SDK task adapters, and reuse the
existing confined Execa executor. If the scoped frontends remain separate
processes, use a private authenticated, bounded Runtime-owned coordination
boundary; it must not be an alternate agent-facing job protocol or a second
unconfined execution framework. Evaluate consolidating Commands frontends
at the existing gateway owner before adding IPC. Do not expose a scheduler
socket or execution ticket to project subprocesses.

| Current source owner                                                                                                                                                                                                                 | Required adjustment                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/commands.json`, `runtime/src/mcp/commands-catalogue.ts`                                                                                                                                                                      | Replace literal exclusive policy with reviewed sharing and conflict/resource declarations; reject unsupported combinations; regenerate/approve through existing catalogue workflow.                                                                                                                                                                                                     |
| `runtime/src/mcp/commands-main.ts` (`createWorkspaceLease`, `resolveCommandsScope`, `startCommandsServer`)                                                                                                                           | Move process-wide competing lease admission and shared scratch/cache coordination to the scheduler. Retain durable execution/cleanup evidence and explicit uncertain recovery. Do not delete old locks during migration without quiescing/reconciling them.                                                                                                                             |
| `runtime/src/mcp/commands-server.ts` (`createCommandsMcpServer`, `createTask`, `ActiveCommand`)                                                                                                                                      | Authorize and resolve argv before scheduler admission; create independently owned subscriptions and fan out bounded progress/result. Replace immediate lease refusal and one-task/one-process cancellation with subscriber detach and last-subscriber cleanup. Revalidate queued grants and inputs before launch.                                                                       |
| `runtime/src/mcp/commands-execution.ts` (`prepareCommand`, `runApprovedCommand`), `command-process-tree.ts`                                                                                                                          | Keep execution and descendant cleanup single-owned per actual run. Derive trusted effective execution semantics, resources and input identity; qualify read-only Git profile, isolate or serialize cache/output writes; report input freshness. Preserve OS confinement and cleanup uncertainty.                                                                                        |
| `runtime/src/mcp/command-task-store.ts` (`DurableCommandTaskStore`)                                                                                                                                                                  | Model separate subscriber task records and one execution lifecycle; preserve owner checks, durable terminal results, bounded retention and independent cancellation/revocation. A subscriber cancellation must not mark a still-needed execution settled. Reconcile interrupted execution once, then project each authorized task outcome.                                              |
| `runtime/src/mcp/chatgpt-backend-pool.ts` (`ScopedController`, `admitted`, `PooledBackendController`) and `gateway-admission.ts`                                                                                                     | All combined external and locally admitted Commands routes use the same scheduling owner. Preserve trusted conversation/session/workspace/role binding, private grant handling, independent task pins, idle/retirement behavior, and actual execution affinity across generation cutover. Do not implement generic MCP request coalescing here: unrelated tools have different effects. |
| `runtime/src/platform/mcp-gateway-service.ts`, `runtime/src/config/render-chatgpt-supergateway.ts`, `runtime/src/shared/autodev-home.ts`, `runtime/src/cli/lease.ts`                                                                 | Provision a single protected scheduler state location and generation owner; align CLI inspection and gateway environment rather than relying on inherited provider-home defaults. Ensure old/new generations cannot execute conflicting work during migration or restart. Replace lease operations with scheduler recovery/inspection of actual execution evidence.                     |
| `runtime/src/mcp/mcp-telemetry.ts`, `gateway-observations.ts`, `runtime/src/control-api/`, `core/`, `console/src/features/mcps/`                                                                                                     | Separate execution counts from tool-call/subscriber counts; publish live running, joining, queued, cleanup-uncertain and unavailable states through existing MCP runtime observations and authenticated Console resource. Bound dimensions and retention; do not expose other sessions' task IDs or raw output to agents.                                                               |
| `runtime/tests/commands-mcp.test.ts`, `commands-mcp-integration.test.ts`, `command-workspace-lease.test.ts`, `command-task-store.test.ts`, `gateway-local-admission.integration.test.ts`, `chatgpt-supergateway.integration.test.ts` | Migrate exclusive-admission assertions to real single-flight, independent ownership, conflict queue, changed-input, cancellation, crash and generation-handoff fixtures. Keep all existing confinement/approval/uncertain-cleanup negative tests.                                                                                                                                       |

#### Equivalence and freshness

Compute a trusted execution key from the physical workspace identity and
overlap scope, approved catalogue and command ID, fully resolved arguments,
executable/toolchain identity, effective environment/profile and permitted
result visibility, and a verified command-specific input revision. Include
dirty and untracked inputs, dependency and configuration state, ignored
inputs actually consumed, and symlink targets where allowed. Git HEAD or a
hash of argv alone is insufficient. Exclude generated outputs only after
proving they cannot be inputs to that command. The approved `generatedOutputs`
list names exact outputs produced by that validation command; the observer
checks each output path and kind and rechecks parent directory membership.
The approved profile owns the command-specific output and isolation declarations;
the observer must not infer exclusions solely from directory names or ignore
rules. Fresh execution-private scratch and independently proven non-semantic
caches are not inputs; persistent caches that can affect execution remain
covered. Prefer a verified
immutable input snapshot where compatible; for live-workspace execution,
establish start and completion evidence and track modifications throughout
the run.
File events may optimize invalidation but cannot prove absence of changes
after event loss or a change-and-restore race. Filesystem MCP, native tools
and manual writes are not all governed by the Commands scheduler. If
input coverage or stability cannot be established, do not join and do not
claim a successful process exit proves the latest source revision. Queue a
fresh run for a newer request; label earlier results with their observed
input freshness. Do not add caller-controlled fingerprints or general
content-addressed result caching.

#### Scalable input observation — pending

**Installed follow-up (2026-12-16):** A scoped release test (`0d294c0cf17145f395911b96386ab088`) recovered the running receipt with the same key and passed 6/6, with cleanup verified; freshness was nevertheless `unverified/input_changed` after a VCS filesystem race (100,831 entries; 10,869 ms initial observation, 4,942 ms recheck, three attempts). A separate successful single-file `tmp/` deletion triggered a goal-validation observation that stopped at the 225,000-entry ceiling in dependencies (71,117 source, 146,368 dependency, 7,515 VCS, zero cache; zero bytes hashed; 5,298 ms). The file was confirmed absent. Other edits were visible during the probe, but the precise race and coverage-expansion causes remain unknown. Qualify the canonical scratch-only mutation rule and command-aware coverage, preserving unaffected evidence and actual command outcomes; do not increase caps alone. Reproduce with concurrent Git metadata and real dependency/source mutations to prove that only irrelevant churn is excluded.

The [canonical scalable freshness contract](autodev-console-target-state.md#scalable-command-input-freshness)
supersedes whole-workspace observation as the routine strategy, without
weakening input equivalence, authorization or confinement.

**Source follow-up (2026-12-16):** The revision now covers the toolchain generation. A coverage names the approved executables and the reviewed toolchain roots the run used, and their physical identity is folded into the revision digest on both sides: the command's own observation and a later re-observation of the same coverage combine the covered workspace's digest with the same toolchain generation, so a replaced or moved toolchain cannot keep an earlier pass valid. A toolchain root contributes its installation identity (device, inode, mode, birth time) rather than its timestamps, so package-manager churn inside a toolchain home still does not read as a changed toolchain. A toolchain path that can no longer be read fails the observation with `execution_identity_changed` instead of reporting a different digest. Coverage records written before this change carry no toolchain, so those checks re-observe as changed and must be re-run. This lands only the toolchain half of the proportional-coverage item: the dependency tree is still covered by full workspace traversal, and narrowing the covered roots to a command's relevant subtree and verified dependency closure remains open.

**Source follow-up (2026-12-16):** The bound on concurrent input observations is now host-wide, not only per process. The gateway starts one backend process per workspace and role, and each of them used to keep its own budget of two goal and two standard observations, so the host could run as many probes as it had backend processes. Every observation now takes a slot in shared state under the Runtime's own run directory (`observation-admission`), guarded by one exclusive lock, so the count and the admission happen in the same critical section: four goal slots and eight standard slots for the whole host, and a goal observation may use a standard slot when no goal slot is free. A slot whose owner is gone, or that outlived any observation, is stale and is reaped, so a killed backend does not hold capacity. The shared state is a security boundary, not a convenience: a shared directory that is a planted link, or one another account could write, is refused instead of used, and the refusal is reported as an unavailable bound rather than silently observing without one; a run directory reached through a link still resolves physically to one shared state for the whole host. Either refusal is a capacity failure, so the command still runs without a freshness proof and the goal asks for a retry. Cross-process enforcement is proven by a second process reading the same shared state and being refused by the same bound, and by six competing processes never exceeding the bound. Installed cold/warm/concurrent profiling and the measurement of the dominant subtrees remain open.

**Source measurement (2026-12-16):** The observation cost is now measured rather than estimated. `scripts/observation-profile.ts` observes a workspace cold and warm, in both lanes, and attributes the entries to the bounded input classes the probe reports (source, dependencies, version control, cache). When a pass cannot finish, it names the workspace entry the pass stopped at; Commands results and telemetry carry only that entry's class. `--command=<id>` measures the coverage an approved command actually observes next to the same workspace observed without a coverage descriptor. On this checkout the whole workspace exceeds both lanes' entry budget -- 150,000 entries in the command lane and 225,000 in the goal lane -- so an observation of it never completes, the coverage precedes the hashing, and every check over it stays unverified. Under the `test` command's own coverage (four excluded and two isolated entries) the same workspace completes in the goal lane: 102,873 entries, 4.86 GB, 8.1 s cold and 1.7 s warm with 87,983 cache hits and 12,135 reused listings; the command lane's 1 GiB byte budget is exceeded at 1.03 GB. The command lane's cold failure is a warm-up artefact rather than a structural limit: both lanes share one revision cache, so an observation that follows a goal observation proves the same coverage with nothing rehashed -- 102,873 entries, 0 bytes, 1.7 s, 87,983 cache hits -- and succeeds within the command lane's budget. Measured at `9af788c24`, the coverage's cold total was 4.86 GB in 8.1 s, reported as one total with only the entries attributed to a class; dependencies were 75,962 of those 102,873 entries (74 percent), so the installed dependency tree -- not the sources -- dominated the traversal, and the dependency share of the bytes was not measured. The probe now attributes the bytes each input class cost as well as its entries, so the second measurement (2026-12-17, this checkout at `79e70c267`) reads the split: the goal lane's cold pass over the `test` coverage is 111,259 entries and 4,896,754,666 bytes in 9,239 ms -- 3,043,901,383 bytes of dependencies (62 percent), 1,304,961,784 of sources (27 percent) and 547,891,499 of version control (11 percent), the classes accounting exactly for the total. The command lane stops at its byte budget with 1,077,244,172 bytes -- 547,891,499 of version control, 516,207,846 of sources and only 13,144,827 of dependencies -- so it spends its budget before the dependency tree is reached. The split names two narrowing targets the entry counts could not: the dependency tree holds three fifths of the bytes, and 895,978,889 bytes of the 1.30 GB source class are the console's own Next.js and Turbopack caches (`console/.next`, `console/.next-dev` and two `console/.next-staging-*` trees), which the approved catalogue does not declare as generated outputs. A coverage may narrow only with the command's own read boundary: a path left out of the coverage must also be unreachable by the command, or a change there could change the outcome the pass proves. Each cold and warm row starts from its own empty revision cache, so a cold number is cold rather than the cache another measurement filled; the steady-state row deliberately follows a goal observation and is warm by construction. A synthetic 20,005-entry checkout costs 0.95 s cold and 0.34 s warm with nothing rehashed, in both lanes alike. These are source measurements of the current tree: they are not installed qualification, and they do not yet narrow any coverage.

**Source measurement (2026-12-18, measured against this checkout at `a0d4fe6dc`):** the installed dependency tree is now a fact the coverage can be built from, rather than a claim a lockfile makes. `runtime/src/mcp/dependency-closure.ts` resolves the closure of a checkout through the installed tree: every declared dependency is resolved by name from the depending package's own directory, the way Node resolves it, and the resolution continues transitively through the packages it finds. A required dependency the tree does not provide, and an installed manifest that cannot be read, both leave the closure incomplete; an optional dependency the platform does not need, and a peer its manifest marks optional, do not. `runtime/src/mcp/workspace-packages.ts` is the single owner of which packages the workspace has and what each declares, so the command selector and the closure read the same facts and a workspace that cannot be read is reported rather than silently seen as smaller. The closure of this checkout is 1,138 packages; 290 of its 303 unresolved declarations are optional platform binaries for other platforms and 13 are peers their manifests mark optional, so no required dependency is missing. Its `node_modules` part is 72,102 files and 2,931,123,495 bytes, and the workspace's own packages add 7,372 files and 205,147,956 bytes that the probe attributes to the source class rather than to dependencies. Measured against the `test` coverage's dependency class (3,043,899,319 bytes), the closure keeps 96.3 percent and leaves 112,775,824 bytes (3.7 percent) outside it. The installed store holds nine packages the closure does not reach, 108,840,550 bytes in all: one orphan that nothing the closure reaches declares and that no lockfile entry names (`@ataraxy-labs/sem@0.30.1`, 90,145,592 bytes in twelve files), six duplicate installs of a version the checkout declares (`@ganglion/xacpx`, `incur`, three copies of `@agentclientprotocol/codex-acp` and `lsp-mcp-server`), and two copies of an older `vscode-jsonrpc` (5.0.1 while 9.0.3 is the version in use). Narrowing the dependency subtree by the transitive closure alone therefore saves at most 3.7 percent of the dependency bytes, because the virtual store already holds little beyond what the workspace reaches. The selection is where the saving is: the closure of `core` is 3 packages and 36,148,614 bytes, of `data` 31 packages and 52,935,505 bytes, of `runtime` 402 packages and 2,324,177,164 bytes, of the root package 998 packages and 2,559,240,180 bytes and of `console` 550 packages and 2,698,401,063 bytes, because the console and the root package depend on the Runtime package and inherit its agent executables. The byte classes a dependency closure cannot reach are unchanged and stay the real targets: the console's own Next.js and Turbopack caches -- `console/.next-dev` 562,571,094, `console/.next-staging-goal-contract-48294` 123,776,019, `console/.next` 109,156,658 and `console/.next-staging-perf-history-20261211` 100,550,685 bytes, 896,054,456 in all -- and the version-control class (550,773,198 bytes in this run). Only an enforced read boundary can narrow those, and a coverage may narrow only with the command's own read boundary, so the coverage authority and the sandbox boundary have to change together. The profiler reports the closure beside the observation it explains (`node scripts/observation-profile.ts --command=test`); it resolves that same 1,138-package tree in 287 ms, every figure in this paragraph comes from that run, and a closure that reaches its package bound is reported as truncated rather than as a closure that knows less than it claims. Nothing is narrowed yet: the coverage still names the whole workspace, the sandbox still grants the whole workspace, and the closure is now the verified input a narrowing would be built from.

**Source follow-up (2026-12-16):** Goal invalidation is now path-aware. A filesystem mutation whose effect is proven to be confined to one resolved workspace path scopes the goal's mutation fence to that path; a mutation that could touch more than one path -- a directory creation, a move, a copy, a tool that creates the parent directory, a link, or an unobservable target -- stays broad and invalidates every check it precedes. The fence reaches only the checks whose measured coverage includes the mutated path. A path a check's coverage excludes is that command's own declared output rather than one of its inputs, so a mutation confined to it leaves the check's evidence intact; a check without a comparable coverage cannot prove it is unaffected and is still invalidated. The scoped fence is persisted with the goal and survives a restart. Completion still re-observes each distinct coverage, so this preserves unaffected evidence rather than removing the completion-time re-observation.

**Source follow-up (2026-12-16):** The revision authority is now coverage-scoped. An observation produces one digest over the inputs it covered, and the coverage itself -- the workspace-relative roots observed and the workspace entries excluded -- is a durable descriptor recorded with the result and with each goal check. Goal completion observes each distinct coverage once and compares a check only against a fresh observation of its own coverage; a revision of one coverage is never compared with another. A command whose coverage reaches outside the workspace (a shared persistent cache) projects no goal evidence at all: it previously projected the workspace part of a combined digest, which was not independently reobservable. Persisted goal records written under the previous workspace-only digest format keep their process outcome but lose the incomparable revision, are marked stale, and must be re-run to regain comparable evidence. The coverage descriptor alone does not enforce an input boundary; narrowing it must be paired with approved execution confinement or an independently proved non-interference contract. Until then, commands retain whole-workspace readable coverage. Focused suites pass: the observer (32), goal store (63), scheduler coalescing (14), command catalogue and the external-workspace goal flow (17).

**Dependency generation (source, 2026-12-31):** A command-aware coverage identifies the installed dependency generation by its set and its resolution. `installedResolution` in `runtime/src/mcp/dependency-closure.ts` lists every `node_modules` directory the covered packages may load from, with the names each offers and the target of each link, so moving a declared or hoisted link between two installed versions ends the evidence. Package contents are still proved by the observer, which stats every covered file and rehashes the changed ones. Coverage roots accept any name an installed package has, and the sandbox grants the workspace directory's own listing so that a confined process can start there. AutoDev's own checks do not use a narrowed coverage yet: their arguments are conditional, and packages they leave out hold shared configuration.

**Refreshed installed/source follow-up (2026-12-16):** The refreshed Runtime admitted the two deletion-admission/persisted-evidence tests (2/2, execution `43f4dc357f81489088f0426b640ef109`); process success was accompanied by `unverified/unsupported_input`, coverage/filesystem_race, zero entries. The committed observer compared separately constructed coverage objects by reference, rejecting even unchanged coverage before the probe. The exploratory jscpd selector/manifest planner also proposed partial roots without an enforced read boundary, and the Git configuration guard used path-based stat on a file descriptor. Source removes that speculative narrowing, retains the canonical descriptor and bounded explicit-root probe machinery, rejects re-certification of historical partial descriptors until confinement is independently enforced, and uses descriptor-based fstat for the guard. A readable symlink to excluded generated output or a directory target with only a selected descendant observed cannot establish unchanged inputs. The independent audit confirmed that the current sandbox permits all non-denied workspace reads, the nested .claude/worktrees checkout has no node_modules, and toolchain directory identity and install markers are not complete generation attestations. Do not blindly exclude the nested checkout, dependencies or Git metadata. The three initial observer failures were reproduced (41/44, `aadad98bb01543fbba67a40821980d07`); after correction the observer, scheduler, goal store and hosted-evidence suite passed 108/108 (`574fddc4a122439aad6ae645297013fd`), including new alias and conservative-coverage regressions. Explicit-root fixture cold/warm: 7 inspected entries, 65/0 content bytes, 6/4 ms, three warm content hits; the missing root lookup and its parent are both counted. The installed gateway still used the pre-fix observer, so the successful test result was unverified, not current input proof. Scoped typecheck exposed the file-descriptor error (corrected in source) and an independent CodeGraphContext test type error. A concurrently modified ACP patch blocked the final formatting and regression repeat with pnpm dependency-verification failure; host qualification and redeployment remain pending. No limits or confinement requirements were relaxed.

**Source follow-up (2026-12-16):** Literal deletion is now distinguished from validation at goal input-observation admission. An approved `rm` operation records its real process outcome and durable mutation settlement without launching full pre/post input probes to establish its own result. The existing mutation fence remains conservative; selective invalidation and proof of unaffected evidence still require the coverage-aware revision authority. The catalogue regression passed (1/1, execution `8902d01099fa47399a3a0bc201f34c7c`, unchanged inputs). The still-installed observer scanned 100,902 entries before and after that scoped test (17,448 source, 75,866 dependencies, 7,588 VCS, zero cache); initial/warm observations took 3,723/1,779 ms, hashing 1,246,197/0 bytes. These are baseline observations, not proof that the deletion change has been deployed. A nested `.claude/worktrees` checkout was discovered during source inspection; it is a candidate for coverage expansion, not yet a proven cause, and must not be blindly ignored.

The scheduler previously allowed the subscriber deadline to overwrite an already settled process outcome during post-run input observation. It now aborts the observation at that deadline without replacing the actual process status, exit code or output. Explicit cancellation/revocation, cleanup and pre-settlement timeouts are unchanged. A deterministic mocked-deadline regression and the existing cancellation, coalescing and admission tests passed (21/21, execution `39b6ce0bef854d42aefaf62d01553df1`, unchanged inputs). A combined run initially passed 23/23; the later repeat passed the scheduler tests but failed a hosted result attribution assertion in concurrently changed code (`ff0a30e46bd84c85972e12c5140c1451`). Do not interpret the scheduler pass as qualification of that separate gateway regression.

**Observed regression (2026-12-15):** Scoped Commands MCP tests and lint of
`tests/rulesync-commands.test.ts` completed successfully but returned
`inputFreshness: unverified`, `inputObservationFailure: entry_limit`.
The probe reported `stage: coverage`, `classification: capacity_limit`,
225,000 entries, zero bytes processed, and `inputClass: cache` (a formatting
attempt also reported `dependencies`). The current
`runtime/src/mcp/command-input-revision.ts` traverses the physical workspace
and persistent command cache regardless of selectors, subject to 150,000
entries / 1 GiB / 10 s normally and 225,000 entries / 16 GiB / 45 s for
eligible goal validation. Coverage precedes hashing, so warm file-hash
caching does not avoid the expensive traversal or its entry cap. The exact
dominant subtrees and their semantic relevance still require measurement.
This is a scalability defect, not a reason to relax correctness or just
raise the hardcoded budgets.

Implementation and qualification order:

1. Profile cold/warm observation separately from actual command time and
   attribute coverage, hashing and recheck cost to bounded input classes
   (source, dependencies, caches, VCS, generated outputs). Reproduce the
   installed failure and record baseline counts, wall time, CPU and memory.
2. Extend the existing approved profile/catalogue and selector resolver
   with conservative relevant-input coverage. Account for imports,
   transitive project dependencies/dependents as required by the operation,
   test discovery, shared configuration and dynamic reads. Enforce any
   claimed read exclusion or prove non-interference; unknown coverage
   stays conservative. Centralize scratch/cache/generated-output policy.
3. Refactor the existing trusted revision owner into reusable incremental
   source and independently verified dependency/toolchain observations.
   Reconcile external changes and lost events, verify actual dependency
   artifacts and resolution, invalidate on installs/repair, and retain
   bounded reconciliation after restart. Share equivalent in-flight
   observations safely; do not add a second revision authority or cache
   completed command results.
4. Update scheduler and goal observation consumers to compare the same
   coverage-specific revision, retain unaffected checks, and report
   successful execution independently of proof failure. Retain all
   authorization, cleanup, revocation and uncertain-mutation safeguards.
   Persistent capacity failure must have actionable diagnostics and no
   futile retry loop.
5. Add deterministic correctness and performance regressions: large
   unrelated dependency/cache trees, cold/warm/repeated scoped checks,
   concurrent callers, relevant and irrelevant edits, dirty/untracked and
   ignored inputs, config and lockfile changes, installed dependency
   tampering, symlink replacement, lost events, external edits and
   change-and-restore races, interrupted installs, restart and uncertainty.
   Confirm no false join or false fresh pass and no unnecessary invalidation
   of independently covered unaffected checks. Qualify whole-workspace and
   consumer-profile checks as well as scoped checks; establish measured
   latency/resource budgets and verify the deployed AutoDev checkout
   (including a tree exceeding 225,000 entries) through actual Commands MCP
   and goal completion. Record before/after measurements and outstanding
   platform limitations.

**Source progress (2026-12-15):** The approved AutoDev profile now declares
`cacheScope: "execution"` for its verified-input typecheck, test, lint,
format check, Knip and duplication checks. Their XDG cache/data/runtime
paths use the execution's existing fresh scratch boundary; the persistent
Commands cache is explicitly denied to reads and writes by Seatbelt.
Dependency installation and unqualified consumer profiles retain their
persistent cache semantics. The observer uses the same declaration and
does not traverse the persistent cache for these validations. The probe
also reports bounded `entriesByInputClass` counts for source, installed
dependencies, VCS and persistent cache, including on capacity failure.
A deterministic entry-limit fixture proves shared coverage fails at eight
entries while execution-private coverage succeeds at four, with unchanged
warm content hashing, cache mutation independence and installed dependency
change detection. The native pnpm fixture verifies the checkout-local
store and stale-dependency refusal with the private-cache environment.

**Follow-up and live qualification (2026-12-15):** Equivalent observations
admitted before probe launch now share a single probe, keyed by trusted
execution identity or workspace coverage and observation purpose. Late
requests require a new observation; each subscriber cancels independently
and the final cancelling subscriber waits for probe cleanup. No completed
revision is reused. The second metadata pass still stats every directory,
but skips a repeated listing when its full stat identity is unchanged;
changed membership is re-enumerated and all excluded paths are checked
again. The probe reports `directoryRechecksAvoided`. Goal completion
requests observations only for the latest eligible passing run of each
command and scope; historical failures and passes remain in the record.
Regression fixtures cover cancellation, late admission, changed directory
membership, excluded-output churn and superseded observations.

Live installed Commands MCP measurements on the AutoDev checkout:

| Metric                          | Before private-cache policy | After private-cache policy |
| ------------------------------- | --------------------------: | -------------------------: |
| Coverage entries inspected      |       225,000 (entry limit) |         100,332 (complete) |
| Source                          |                      17,409 |                     17,409 |
| Installed dependencies          |                      75,715 |                     75,715 |
| VCS                             |                       7,208 |                      7,208 |
| Persistent cache                |                     124,668 |                          0 |
| Cold content bytes processed    |   0 (failed before hashing) |              4,642,755,772 |
| Cold/warm observation time      |           4,841 ms (failed) |          14,884 / 3,951 ms |
| Warm directory listings avoided |                Not measured |                     11,862 |

Subsequent live scoped lint, format and full typecheck returned
`inputFreshness: unchanged`. A concurrent VCS change during a different
run correctly returned `changed`. The original persistent-cache entry-limit
failure is resolved for these observed runs without raising limits. These
measurements are not a universal performance budget: all readable workspace
inputs, including installed dependencies, still receive conservative
coverage. Independent validator review confirmed the source wiring but
could not launch nested Seatbelt from its confined environment. Host-only
security qualification, independently verified dependency generations,
incremental command-specific source coverage, selective goal invalidation
and full end-to-end goal completion qualification remain outstanding.
The focused observer, scheduler and goal regression suite passed 97/97;
full repository typecheck passed with unchanged inputs. The full non-host
regression command reported a root-suite nonzero exit while continuing
workspace suites (execution `b10f4ede78b14cfa9cceb4cf60c4c831`).
The gateway returned `UNAVAILABLE` on rejoin and on a separate root-suite
retry, so terminal results and specific failing tests could not be
recovered. Full regression and build qualification are not signed off.

**Refreshed gateway follow-up:** Both interrupted receipts were recovered
as unknown outcomes, not replayed; another root-suite attempt returned
`UNAVAILABLE`. Targeted catalogue, generated operation type, RuleSync,
Commands integration and 137 observer/scheduler/goal regression tests
passed with unchanged inputs; full typecheck passed again. Fresh warm
observations continued to inspect zero persistent-cache entries. The
digest audit also found that the old disposable file-hash cache could
persist a denial marker as a content digest. Cache format 2 retains only
actual content hashes, hashes access-denial state separately and rechecks
denied access; old cache records are discarded, requiring one cold scan
after deployment. A controlled access-boundary regression verifies denial
followed by readable content and warm reuse. Full build reached the
Console's Turbopack production build but failed when its PostCSS worker
attempted to bind a local IPC port under the Commands sandbox. This is
distinct from the input observation capacity defect.

**Incremental coverage follow-up:** The digest cache now also retains
verified raw directory membership, keyed by full directory stat identity
and read boundary. The cache rejects obsolete formats without a
compatibility path. Warm coverage reuses unchanged listings;
it still stats every entry, reapplies the approved exclusions, and
performs the closing metadata verification. Content digests crossing read
boundaries require an independent successful file open and identity check.
Goal-only probes enforce the same declared isolated paths as the
corresponding workspace coverage. The observer records
`directoryListingsReused` separately from closing directory rechecks.
Coverage uses directory cursors and at most 32 concurrent metadata
operations; hashing and recheck use bounded workers rather than promises
queued per entry. Workers stop admission on failure and settle admitted
operations. No entry, byte or time limit was raised.

A 170-entry nested dependency fixture verified that a 100-entry allowance
fails, full coverage succeeds, all ten directory listings are reused on a
warm pass, and replacing one dependency file relists exactly one directory
and rehashes exactly one file (159 unchanged content hashes reused).
Read-boundary transitions, generated-output churn and changes during
observation retain their regression coverage.

Goal coverage sets now have one canonical order independent of catalogue
declaration order. Completion-time revision observations are bound to a
trusted snapshot of the current goal, its mutation fence and latest
checks, rechecked under the store's writer lock. A concurrent check or
mutation requires new observation rather than certifying newer evidence
from older measurements. When capacity is exhausted partway through
multiple exclusion sets, completed measurements are retained, changed
measured checks are marked stale, unmeasured checks remain pending
reobservation and completion remains held. Unknown workspace mutations
still invalidate conservatively.

**Verified evidence recovery and read-policy audit:** Previously verified
passing checks invalidated by workspace mutation now retain a durable
reobservation requirement. They remain stale until the trusted completion
path independently observes the identical workspace digest under the
original exclusions and checks the evidence snapshot under the writer
lock. A missing observation never restores evidence; a measured mismatch
ends recovery eligibility, and a result that arrived stale is never made
eligible. This retains unaffected workspace evidence without assuming that
a mutation was confined to the path the caller named. The current
workspace-revision contract is unchanged; complete external toolchain and
persistent-cache generation proof, path-aware mutation invalidation and
transitive command input confinement remain outstanding.

The current disposable cache format (4) binds read attestations to the
trusted probe profile (with the execution-private scratch boundary
normalized), physical read roots, isolated paths and process user/group
credentials. Each identical file or directory identity retains at most
eight independently established read attestations. A different policy
must confirm readability before reusing a content digest, and independently
enumerate a directory before reusing its listing. Regression coverage
holds roots and file identity constant while changing policy, confirms
denial cannot inherit a readable hash, and verifies that alternating two
readable policies retain warm directory reuse. No completed revision,
unverified content digest, or previous cache format supplies proof.

The combined observer/scheduler/Commands/goal/CLI-MCP parity suite passed
142/142 with unchanged inputs; the deployed observer still inspected zero
persistent-cache entries and took 3,444/3,722 ms on warm pre/post scans.
These live measurements precede deployment of the new directory-cache
format and bounded traversal implementation; they are not a production
benchmark of those changes. Scoped lint and formatting passed. Full
typecheck was blocked by the concurrent workflow validation change
(`tests/workflows.test.ts:339`, TS7022); the earlier manifest/lockfile
mismatch was resolved by the concurrent dependency work. Full repository
regression, production build, host-only confinement and installed goal
completion qualification remain open. Follow-up source regression passed
143/143 combined tests before the read-policy change, and 82/82 goal and
observer tests including the read-policy change. Final combined
qualification passed 145/145 tests (143 Runtime plus two generated
operation-type tests); scoped lint and formatting passed. The live
observer completed both coverage passes (100,581 entries each, zero
persistent-cache entries) but correctly reported changed inputs during
the concurrent work, so this is successful process/regression evidence,
not an unchanged-input acceptance receipt. The source cache format is
not yet independently qualified in the installed gateway. Full typecheck
continued to report the unrelated workflow-test TS7022 (now line 354).

**Observation admission and physical content reuse:** Both observation
lanes now have explicit per-process admission limits (two larger-budget
goal probes and two standard probes). A goal may use available standard
capacity; an overflow returns `observation_capacity` without starting a
probe. Capacity remains occupied until the admitted observation settles,
including failure cleanup. This bounds the previously unlimited standard
fallback lane without changing the entry, byte or timeout limits.
Host-wide qualification across distinct backend processes remains open.

The hash stage now shares a single in-flight content digest among
hard-linked paths with the same full physical file identity. Each path
remains independently covered and must have its own cached read
attestation or independently open and check its file identity before
digest reuse. The closing metadata check still covers every path. This
reduces duplicate reads of installed hard-linked artifacts without
equating different inodes, excluding dependencies, or ignoring a link
replacement. The `contentIdentityHits` diagnostic distinguishes this
reuse from ordinary path-cache hits. Added deterministic regressions
for saturated observation lanes, failure settlement, hard-link content
mutation/replacement and a denied alias under a different read policy.
The host external-link fixture now separately verifies stable digest
coverage and expected cold/warm directory-listing counters.

**Validation blocker (2026-12-15):** After the hosted durable-receipt
cutover, a scoped Commands test was rejected before execution because a
valid `idempotencyKey` is required, but the available connector's
advertised test schema did not contain that argument. No admission
requirement was bypassed. Delegated validator task
`task-8eae3183-e97` started, but a later watch failed with the XACPX
backend exiting (code 2) before MCP initialization. Terminal validation
results were unavailable. TypeScript language-server diagnostics reported
zero errors for the three changed TypeScript files; this does not replace
test, lint, format or build execution. The source gateway's hosted
tools/list projection adds the submission-key property, so the observed
connector mismatch needs installed discovery/refresh qualification rather
than a speculative removal of the admission requirement. The admission
and hard-link changes were not yet qualified at that point.

**Refreshed connector and live follow-up (2026-12-15):** Discovery now
advertises the hosted submission key. A keyed scoped test
(`da8ac40e80a0449baf944ce2f7722b14`) was admitted, but rejoin returned
`UNAVAILABLE` and recovery subsequently returned interrupted/unknown
without replay. A distinct intentional submission
(`821469aca25d4d099a90634f325ff61d`) completed 43/43 observer/scheduler
tests, including both new admission and hard-link regressions. Its
pre/post observations completed with unchanged inputs: 100,695 entries,
75,867 dependency entries, zero persistent-cache entries, 11,942 directory
listings reused on each pass, 2,911/2,737 ms; the post-pass rehashed zero
bytes. The installed observer now emits the directory and physical content
reuse diagnostics. No physical hard-link hits occurred on this live warm
scan; the hard-link benefit is established by the fixture, not a measured
live cold-cache improvement. The prior validator task was recovered as
cancelled without a result.

The scheduler now only projects a workspace revision for goal evidence
when its trusted observer declares that the persistent cache is outside
the command's read boundary. A combined workspace/cache revision can
still prove unchanged execution inputs and permit coalescing; its workspace
component alone cannot independently prove the later state of the cache.
Shared-cache commands retain their real outcomes and freshness diagnostics
but cannot claim independently reobservable goal evidence through that
partial digest. A complete coverage descriptor and external toolchain
generation proof remain required for the full target. Expanded tests
passed 149/149 with changed inputs during concurrent repository work;
this is source regression evidence, not unchanged-input acceptance.

For the distinct production build failure, the approved AutoDev catalogue
now declares local IPC for build using the same narrow entitlement as
test, preserving exclusive mutation ownership. Catalogue, approval and
command-rules tests passed 48/48 with unchanged inputs. The actual
installed production build remains to be qualified after the changed
catalogue is installed. Full repository typecheck and scoped ESLint
and Prettier checks subsequently passed with unchanged inputs. The full
regression submission `c088febaa2c94ece83f5e793efc1f780` (key
`freshness-full-regression-20261215-07`) returned running receipts with
observable progress. Root execution reported exit 1 before continuing
into the workspace suites; one workspace reported 556/556 tests passing.
A terminal receipt and exact root failure details were not yet available.
Retain the same submission key for retrieval; do not replay an uncertain
execution.
Track these in [TODO](TODO.md).

#### Execution and subscriber lifecycle

Bound the per-workspace and host queue, execution count, subscriber count,
result bytes and retention. Use fair conflict-aware FIFO admission so
constant read traffic cannot starve a queued writer. A queued subscriber
can cancel or expire without ever creating a subprocess. A join requires
its own effective grant and compatible visibility; a weaker or revoked
role never inherits the first caller's authority. Each subscriber has
its own opaque native task ID, owner, deadline, progress and result;
one execution ID remains internal. A late subscriber receives bounded
available progress and the observed result, not a replay of unbounded
logs or another owner's metadata. Detach a cancelled/revoked subscriber;
only stop execution when the last authorized subscriber leaves or the
execution's own deadline/authorization requires it. Completion input
observation must select a surviving authorized subscriber and use its
cancellable observation scope. Recheck membership and authorization after
the asynchronous scan; if the observer detaches or is revoked, the scan
cannot certify freshness. A surviving execution must never borrow a
departed subscriber's authority. Keep resource
ownership through verified descendant settlement. If cleanup is uncertain,
quarantine the affected conflicts and expose an actionable recovery state;
never retry an uncertain mutation or clear a guard by age alone.

Long-running async Tasks must route correctly through the pinned
Supergateway and actual clients before cutover. Ordinary calls are bounded
by the entire transport chain, not just the subprocess timeout; do not
mask the existing upstream Tasks gap by inventing job tools or unbounded
waits. Use native progress only where qualified. Record actual execution
spans once and subscriber admission/wait/outcome spans separately.

Do not retry a mutating command or an uncertain submission automatically. On failure distinguish rejected, startup failure, nonzero exit, timed out, cancelled and uncertain outcomes. Retain uncertainty when completion or termination cannot be established.

### Input observation: dangling links, isolated scratch and race recovery (2026-12-04)

The installed typecheck reported `inputFreshness: unverified` (`input_changed`, `filesystem_race` coverage) after exiting 0. The revalidated root cause was deterministic, not a race: the checkout contained dangling `node_modules` links (hoisted links into a deleted temporary checkout), and the probe treated each unresolvable link as a coverage change on every recheck. Root-level fixes, all fail-closed:

- **Dangling links are a stable input.** An unresolvable link (`ENOENT`, `ENOTDIR`, `ELOOP`) is recorded with its raw target and error code; the recheck verifies the same state. A link that later resolves, or resolves differently, is a change.
- **Isolated paths, declared and enforced.** A validation command may declare `isolatedPaths` (the catalogue isolates `.cocoindex_code` and `.pnpm-store`). The sandbox denies both reads and writes there, so the path cannot be an input, and observation records only its identity (and any link pointing into it). A tracked workspace manifest may declare up to 16 non-overlapping literal workspace-relative `commands.isolatedValidationPaths` (for example `[".claude/worktrees"]` for independent nested checkouts); these narrow non-Git validation commands at invocation, use execution-private cache for comparable observation, and do not enable coalescing. Redirected paths are refused. Explicit file selectors inside this boundary are rejected, and overlap with `generatedOutputs` is rejected. The workspace's `tmp/` is instead an approved generated directory, accessible to commands and omitted from ordinary input revisions under the non-input scratch contract.
- **Whole-workspace checks must prune isolated paths before reading them.** This is the workspace script's responsibility, not a reason to widen the sandbox or rewrite arbitrary package-manager scripts. For example, Prettier 3.10.3 expands directory arguments before consulting `.prettierignore`, so `prettier --check .` can fail with `EPERM` even for an ignored isolated worktree. When the manifest isolates `.claude/worktrees`, both whole-workspace format modes can use a quoted, explicit negative glob: `prettier --check . "!.claude/worktrees"` and `prettier --write . "!.claude/worktrees"`. Keep `.prettierignore` for ordinary tool-specific exclusions and the manifest for the enforced input boundary. The negative glob prevents directory expansion from entering precisely that subtree; it still enumerates untracked files and other directories, including siblings under `.claude`. Never substitute a tracked-file list, silently suppress traversal errors, or drop an actual source-formatting failure. Other tools must use their own pre-traversal exclusion mechanisms.
- **Toolchain roots identify the installation, not its activity.** The execution identity keeps each toolchain root's physical path, device, inode, mode and birth time, not its mtime/ctime, which change whenever pnpm or another process writes beneath it. Replacing the toolchain still changes the identity.
- **Bounded race recovery.** Only `input_changed` is retried, at most `OBSERVATION_MAX_ATTEMPTS` (3) times inside the original observation deadline. `diagnostics.attempts` reports the count, and a genuinely changing workspace still ends unverified.
- **Cheaper traversal, same coverage.** Metadata I/O and hashing run concurrently with fixed limits, the private digest cache skips unchanged files by coverage signature, the probe enforces its own deadline (half the command budget, at least the budget minus 2 s) and keeps partial digests so a cold cache converges. On the real checkout (about 112,000 entries) a warm observation takes about 2.8 s; it previously took about 11 s.
- **Privacy-safe diagnostics.** A failure reports its stage, classification, counts, elapsed time, attempts and the input class (`source`, `dependencies`, `vcs`, `excluded_path`, `cache`), never a path.
- **Per-execution scratch.** `HOME`/`TMPDIR` was one persistent scratch directory per workspace, so every run's leftovers accumulated (about 360,000 entries, mostly test temp homes) and were observed as inputs until the entry limit failed observation. Each execution now gets a fresh private child of the scratch root -- a private directory directly under the host's `/tmp`, named by a digest of the run directory so that every process serving that run directory finds the same root (a path that depends on `TMPDIR` could not, because `TMPDIR` differs between them) -- and the child itself has a bare random name, keeping Unix socket paths under the 104-byte macOS limit; the sandbox grants it only that directory, and it is removed once the execution's processes are verified gone. The scratch root belongs to the run directory it is named by and records that owner; the Runtime reclaims the roots whose run directory is gone -- a root that still holds an execution's files is left alone -- so a host's temporary directory does not collect them. The scratch root is no longer an input, and the probe judges link coverage with the same readable roots a command has.
- **Declared outputs, not ignored directories.** Live observation found three outputs the catalogue had not declared: `console/tsconfig.tsbuildinfo` (typecheck), `.eslintcache` (lint) and pnpm 12's task ledger `node_modules/.pnpm-task-run-state-v1/`, which every pnpm-run command writes. They are declared per command in `generatedOutputs`; nothing else is excluded.
- **Evidence names its coverage.** A command result carries the input coverage it was measured under -- the workspace-relative roots it observed and the workspace entries it left out -- next to the revision digest of exactly those inputs. Goal completion observes each distinct coverage once and compares a verified check only against a fresh observation of its own coverage, so a check made with isolated scratch is never compared with a revision taken without it, and a command whose coverage reaches outside the workspace (a shared persistent cache) projects no goal evidence at all rather than a partial one.

**Installed evidence (2026-12-04, catalogue `sha256:e9bd6302…`).** `commands__typecheck` through the installed gateway returned exit 0 with `inputFreshness: "unchanged"` and a verified workspace revision; both observations completed over 135,045 entries in about 3.5 s each with zero cache misses. Runs that overlapped other agents' edits correctly reported `changed`. Since `sha256:d59525da…` the `test` command declares `allowsLocalListening`. The rest of the confined failures were settled on 2026-12-04 by splitting the suite into a confined lane and a host lane (see "The suite splits into a confined lane and a host lane" above), not by more grants:

- **Host lane (112 tests, named `[host] ...`).** Nested Seatbelt (a `(deny default)` profile cannot permit `sandbox_apply`, so every test that proves a generated profile confines, or runs a command through the supervisor, is host-bound), setuid `/bin/ps` (macOS refuses to exec a setuid binary inside any Seatbelt profile), the Keychain and the user database, the host's Python, `uv`, Chromium and Xcode toolchain (`/usr/bin/git` and `python3` are `xcrun` stubs; `node-gyp` builds `fs-ext`), the network, and the operator's own checkout files.
- **Fixture bugs, fixed.** Socket roots made directly under `/tmp` now come from `createShortTemporaryDirectory`, which prefers `TMPDIR`; Router homes use `createRouterIngressTemporaryDirectory`, sized so the ingress and XACPX sockets never fall back to `/tmp`; hermetic environments pass `TMPDIR`; gate files are polled instead of watched (`fs.watch` needs the host's FSEvents service).
- **Profile gaps, fixed.** The command may read `/dev/zero`, `/dev/fd` and the public TLS configuration under `/private/etc/ssl`; credential-named files inside its own per-execution scratch (a test's fixture home) are not host secrets; and pnpm's request concurrency matches the registry proxy's limit (`REGISTRY_PROXY_MAX_ACTIVE_REQUESTS`), so a confined install no longer gets 503s.
- **A Runtime bug, fixed.** With `USER` unset and the user database unreachable, `keychainAccount` threw, and the throw took down the whole `get-providers` view with an empty 500. The account is now `null` in that case and the lookup skips the account-scoped item.

Measured 2026-12-04 through the same supervisor path `commands__test` uses: the confined lane passes in every workspace (root 1,269, runtime 1,337, console 1,055, core 491, data 357; 0 failed). Unconfined, `pnpm test` passes with the same counts and `pnpm run test:host` passes all 112 host tests. Live through the reinstalled gateway, `commands__test` returned exit 0 with `inputFreshness: "unchanged"`, a verified workspace revision `3eeadbc2…` and `cleanupVerified: true` (145,166 entries, about 3.5 s per observation, zero cache misses). The run before it also passed but reported `changed`, because another agent edited a file mid-run, which is correct.

The dangling links themselves are an operational hazard (a pnpm install run in a temporary checkout whose `node_modules` were symlinked to this one); `pnpm install --offline --frozen-lockfile` in the checkout relinks them.

## 6. Security and authorization

**A fixed command allowlist is not an execution sandbox.** pnpm test executes repository code, and pnpm install can execute package lifecycle scripts. An agent with write access can alter package scripts, dependencies, hooks or test files before running an approved invocation. Constrain every descendant independently of command text.

**Broker versus workload:** On macOS 26.5.2 the operator confirmed that even an outer Seatbelt profile denying only a nonexistent file prevents applying the command's own Seatbelt profile. The Commands MCP server is therefore a trusted installed Runtime execution broker without an outer Seatbelt profile, not a workspace workload. Its in-process registry proxy may reach the approved upstream; every untrusted command and descendant remains subject to the independent default-deny command profile. Do not introduce a separate same-user exec helper or an unsandboxed command fallback. The current source launcher already reflects this decision; actual installed command execution and registry egress remain acceptance gates. Keep the broker on the serving Runtime source/dependency generation, not a newly swapped installation link.

Enforce all of these boundaries:

- Discovery and invocation: grant only the intersection of the installed catalogue, canonical role, workspace, command definition and supported runtime capability. Reauthorize before execution and on task operations. Deny unknown or revoked grants.
- Catalogue integrity: the live catalogue is the installed copy, never the checkout's: editing `config/commands.json` changes nothing until an install, which any orchestrator may run without an approval step. Bind authorization to the installed revision and protect the materialized policy, executable resolution, launcher and privileged Runtime code against replacement or TOCTOU by the same principal. A writable AutoDev source checkout is not a trustworthy live security boundary.
- Workspace: bind cwd to trusted structured context; canonicalize paths and account for symlinks, mounts and overlapping workspaces. No caller-controlled cwd or environment.
- Trust boundary: confine once, at the boundary to untrusted execution. The Commands server is a trusted broker (installed Runtime code, the approved catalogue, task lifecycle and registry proxy) and runs without an outer Seatbelt profile, because macOS refuses `sandbox_apply` inside any restrictive profile; every command and its descendants run under their own mandatory profile, and a profile that cannot be applied refuses the command. Workspace-controlled code never runs outside that boundary. The other MCP servers keep their outer profiles.
- OS confinement: generalize existing Seatbelt/host confinement where proven. Deny writes outside authorized workspace and explicitly scoped scratch/cache areas, and deny reads of protected secrets, unrelated repositories and host credentials. Control subprocess and IPC access, signaling and escape paths. If confinement cannot be established, fail closed.
- Environment: construct a minimal allowlisted environment; do not inherit operator API keys, SSH agent sockets, cloud credentials, tunnel tokens, provider credentials or unrestricted host configuration. Keep secrets out of output, logs and telemetry.
- Network: deny by default for local validation and formatting; grant explicit network access for tests/builds only where required. Dependency installs need reviewed package-source access, registry authentication isolation and supply-chain controls. Do not claim domain-level enforcement if the underlying OS/network boundary cannot provide it. Protect shared caches from cross-workspace poisoning; isolate writable caches where necessary.
- Lifecycle: bind all task operations to trusted principal, role, workspace and authorized session/coordinator scope; task IDs alone never grant access. On revocation, prevent new calls and enforce a documented cancellation/result-access policy. Prevent unbounded background execution and orphaned descendants.

### Initial grants

Proposed policy only; reconcile with the actual canonical role contracts before exposure.

| Tool                 | Orchestrator | Worker | Validator   | Explorer |
| -------------------- | ------------ | ------ | ----------- | -------- |
| install_dependencies | Allow        | Allow  | Deny        | Deny     |
| typecheck            | Allow        | Allow  | Conditional | Deny     |
| test                 | Allow        | Allow  | Conditional | Deny     |
| lint_fix             | Allow        | Allow  | Deny        | Deny     |
| run_script           | Allow        | Deny   | Deny        | Deny     |

A validator may run tests/typecheck only if its role explicitly authorizes the required writes, execution and confinement. No read-only role receives implicit executable access; no sealed playtest role receives a new file or command surface by implication. Other roles default to deny until reviewed. Provider choice never changes these semantics.

### Workspace scripts and host installs (`run_script`)

Profiles name meaning-based operations. A repository's own installer, deploy or generator has no portable name, so each workspace declares the scripts AutoDev may run in the `commands.scripts` section of its tracked root `autodev.jsonc`, for example AutoDev's own:

```jsonc
{
    "schema": "autodev-workspace-config-v1",
    "commands": {
        "scripts": {
            "install:autodev": {
                "description": "Materialize this checkout as the live AutoDev installation, then restart its services.",
                "args": ["--materialize-only"],
                "executionClass": "host_install",
                "hostWriteRoots": ["."],
                "postSettle": "service_restart",
                "timeoutMs": 600000
            }
        }
    }
}
```

- **Declaration.** Core validates the section: at most 16 scripts and fixed arguments only. `hostWriteRoots` and `postSettle` are allowed only with `host_install`. Declaring a script makes it available; there is no approval step.
- **Exposure.** Each profile with a script runner (`autodev`/`pnpm-node`: `pnpm run <script> <args>`; `npm-node`: `npm run <script> -- <args>`; `python-uv`: `uv run <script> <args>`) declares it as `run_script`. The runner is never a tool of its own. The broker synthesizes one definition per declared script: the runner's argv, then the script's fixed arguments, with its class and timeout, run exclusively. It registers `run_script` only when the role holds it (the orchestrator, by default) and the profile runner is launchable, even if its workspace has no declared scripts yet. Bound and unbound discovery use the same stable script-name schema and refer to the selected workspace manifest; they never cache literal script names from a workspace. At every call the broker resolves and validates the exact current declaration, so additions, changes and withdrawals take effect in the warm session without rediscovery. A name that is not declared is refused with the list of declared names. The runner grant and current per-script execution class, confinement and authorization remain mandatory.
- **`host_install` confinement.** The command runs with the operator's `HOME`, the operator's global Git configuration and the broker's search path appended to its own. Its Seatbelt profile allows writes only to the resolved roots (plus the usual workspace, scratch and cache), host-wide reads and process execution (installs build from Xcode, the system Python and native addons), and network only to the registry proxy. It still denies the `.ssh`, `.aws`, `.gnupg` and `.config/gh` secrets and writes to `$CODEX_HOME/workspaces`. The `.env`/`.codex`/`.autodev` denies are lifted only inside the roots and the workspace, which an installer projects from.
- **Deferred activation.** The installer's restart would end the broker that supervises it, so an agent-run AutoDev install passes `--materialize-only`. The confined command cannot reach the Router, so the broker first runs `install-activation.ts check`, which refuses the install before anything changes when the running Router could not be handed over. After a `host_install` with `postSettle: "service_restart"` settles successfully with verified cleanup, the broker spawns `install-activation.ts activate` (`runtime/src/platform/`) detached. That waits 5 s so the result is recorded first, then runs the same activation as a full install: gateway reconcile, service restart, gateway/XACPX readiness and the ChatGPT browser-bridge report. Activation logs to `install-activation.log` in the Commands run directory. A failed or cancelled install activates nothing. The tool answers before activation finishes: `autodev qualify --no-resume --area runtime` then reports in `runtime.serving-release` whether the Router serves the installed release. This path does not update the managed third-party tools (uv, CocoIndex, Antigravity, the GitHub MCP server, Playwright Chromium), the provider host registrations or the ChatGPT tunnel; the terminal install does. Activation installs the checkout's command catalogue into both Runtime homes before the gateway reconcile, so a changed catalogue goes live with the restart, after the install command has settled, and never revokes the session that ran it.
- **Scoped canonical commands.** A generic profile cannot scope a repository's own checks: it does not know the tool behind `pnpm test`, arguments forwarded through a script that chains several tools reach only the last one, and behind a literal `--` (which `pnpm run` forwards verbatim) Vitest ignores the file filter and runs the whole suite (observed 2026-12-19: a one-file run through `pnpm run test:unit -- <file>` ran the full suite for over three minutes; `vitest run <file>` took 0.4 s). A workspace therefore declares the script that scopes a canonical command in the same `commands.scripts` entry: `"scope": { "command": "test", "testNamePatternOption": "--test-name-pattern=" }`. `command` is one of `test`, `lint`, `lint_fix`, `format_check` and `format_fix`, at most one script per command; `testNamePatternOption` is the tool's `--name=` option and only `test` takes it. Where the profile's command declares no selectors of its own (AutoDev's own profile scopes through `check:scoped`), the command gains the shared `paths` selector and, with a pattern option, `testNamePattern`. A scoped call runs the runner, the script and its fixed arguments, then the pattern as `<option><value>` (before any file, because Node stops option parsing at its first positional test file) and each selected path as `./<path>`; an unscoped call runs the profile's command unchanged. The scoped form keeps the command's execution class (the script must declare that class) and timeout, and runs through the profile's runner for every role that holds the command, whether or not it holds `run_script`. Each scoped call uses the current declaration; if the script is no longer declared, scoped calls are refused while unscoped calls still run. The canonical command selector shape is resolved when a scope is admitted; changes that add a previously unavailable selector require a new scope.
- **Worker budget.** A test runner that is told nothing sizes itself to the whole machine, whatever else runs there. The `test` script that scopes the `test` command can declare how many worker processes one run starts: `"workers": { "option": "--workers=", "default": 4 }`, where `option` is the tool's own `--name=` option and `default` is 1 to 64. Every run of that script then passes a count, the whole suite included, and a call can name another with `workers`. The count changes no test selection and is not part of a run's recorded selection, so a goal check stays the same check. Only the script named `test` may declare it, because that is the script the whole command runs. AutoDev never adds a count a repository did not declare.
- **Qualified:** the real `pnpm run install:autodev --materialize-only` completes under this confinement against an isolated home, producing the same home layout as an unconfined run. Host-lane tests prove writes stay inside the roots and away from protected paths and `.ssh`, and that the dispatch, current-declaration lookup and post-settle record work.

## 7. Long-running execution and native MCP Tasks

Use native task functionality where the installed SDK, gateway and actual client support it. Investigate the maintained official extension if the existing experimental implementation cannot meet the required contract. Do not build a parallel custom start/status/poll/result protocol as a shortcut.

Required lifecycle: authorized submission, bounded queue, execution, terminal result (success/nonzero exit/cancel/timeout or explicit uncertainty), bounded result retention and cleanup. Use native task status semantics rather than inventing a new transport schema.

Current implementation: the warm backend pool pins running native Tasks and retains terminal task handles; it must not reap a backend solely because no request is active. The target moves execution ownership out of the pool entirely, while preserving scoped list/get/result/cancel and distinct command, subscription, transport, grant and retention deadlines.

Source progress: the pool now pins native task handles through execution and observed terminal result retention, and prevents idle/LRU/timeout-driven reaping while pinned. Unknown creation outcomes fail closed; missing/expired records alone do not prove execution stopped. SDK task schemas and terminal-state semantics remain authoritative. Retention bookkeeping is bounded by count, but unknown or unlimited lifetimes require explicit recovery. This is not a task authorization store; actual session ownership, recovery, negotiation and live acceptance are still open.

Target: distinguish transport/frontend loss from execution-owner failure. Commands survive ordinary gateway, session and frontend restart under a valid durable execution grant. A crash of the execution owner itself still requires verified safe termination or independently proven recovery. Never report lost tasks as completed or replay uncertain mutations. Retention and logs remain bounded by time and size.

Current implementation (before durable ownership migration): explicit safe termination with a durable record. The backend's own task store implements the SDK's `TaskStore` extension point over the Runtime's private run directory, so a task outlives the process that created it. A task that was still running when its backend ended is reconciled as **failed** with the reason, its result states that the outcome is unknown, and the command is never replayed. A task that had already finished keeps its result for a reconnecting client. Reconciliation is judged by the owning process: a live sibling backend's tasks are left alone, so a second backend never cancels a running command it does not own. Cancellation waits for the subprocess to settle before the task is reported as cancelled, and a backend that closes records its outstanding commands as failed rather than completed.

If native asynchronous operations are unavailable, synchronous calls may be enabled only when they fit the complete independently enforced request deadline and cleanup contract. Otherwise refuse with an actionable capability-gap diagnostic. Do not solve long commands solely by raising gateway timeouts. A provider that cannot support required operations remains a parity gap until live acceptance, not grounds for a direct connection or unsandboxed path.

### Durable execution ownership — pending

The [canonical durable lifecycle contract](autodev-console-target-state.md#durable-command-execution-lifecycle) supersedes backend-owned execution and destructive hosted-result delivery as the target. The existing native Tasks, durable receipts, coalescing and recovery guards are the foundation, not a second system to retain alongside a new job manager.

**Observed incident (2026-12-15):** Full-suite execution `b10f4ede78b14cfa9cceb4cf60c4c831` returned a running receipt and subsequently `UNAVAILABLE` on rejoin. Root-suite execution `54b19824d53d49dba1ac9a2b45925676` also became interrupted/unknown. After a tool refresh both receipts reconciled without replay; a fresh root-suite attempt returned `UNAVAILABLE` again. Scoped tests and full typecheck succeeded. The exact transport/process failure and original commands' terminal outcomes are unconfirmed. Do not attribute this incident to the hosted deadline, installation, idle reaping, OOM or sandbox failure without evidence.

**Source progress (2026-12-15):** Hosted submissions now bind a caller-scoped `idempotencyKey` to their canonical request before forwarding, reject mismatched reuse, and recover existing durable receipts. The interactive wait budget is 8 s; the approved command deadline is unchanged, including script-specific deadlines. Verified terminal results are available non-destructively for 15 minutes; uncertain outcomes stay fenced. Explicit native admission is independent of request abandonment; implicit synchronous tasks remain request-bound and explicit task cancellation requires verified settlement. Late creation and terminal acknowledgements reconcile against the authoritative native record. Receipt registration and terminal transfer are idempotent for the same submission and cannot roll back state, replace terminal output, renew retention, or affect a different submission. Internal acknowledgement failure does not invalidate an already committed terminal result.

**Validation (2026-12-15):** The refreshed installed hosted tools exposed the submission key; lint and seven selected regression suites returned their original execution IDs (`9f24136ed3c14c5093ed5c6601f29f65`, `c1e28a6731a1433d9ee02787862b5862`). 108 tests passed, 9 host-dependent tests skipped; concurrent edits changed the observed inputs. The subsequently updated hosted-index suite passed 14/14 with unchanged inputs. The preceding root/Console/Runtime typecheck passed. However, installed root-suite execution `422918e9e2594fcf97d6c0f44daef462` returned an interrupted/unknown result on same-key retrieval, without replay. This reproduces the owner-lifetime failure class, not its exact cause. Historical diagnostics were insufficient; the current session cannot read private gateway logs. Independent service ownership, authenticated canonical lifecycle operations, and installed restart/real-process qualification remain open.

**Submission binding retention and the lost full-suite receipt (2026-12-16):** The
root-suite execution `c088febaa2c94ece83f5e793efc1f780` (submission key
`freshness-full-regression-20261215-07`) can no longer be recovered: its
durable hosted record was retained only while its terminal result was
readable, and a settled, proven result was deleted with it. Once that
happened the submission key was unbound, so a same-key submission would have
executed the whole regression again instead of recovering the original
execution, and no terminal detail of the original run remained to be
retrieved. The binding now outlives the result it carried: a proven result is
pruned when its own window passes, the submission binding survives it, a
same-key submission is refused with an explicit "not replayed" diagnostic, and
a deliberate new run requires a new key. An uncertain settlement is never
pruned, because it is the fence that keeps an unknown execution from being
replayed, and an expired proven result is recovered from the native task
store when that store still holds the outcome. Retention capacity yields the
oldest expired-result binding before an unresolved submission.

**Root-suite failure diagnosis (2026-12-16):** The root suite's only failure
was `tests/metrics.test.ts`, which still asserted `upload-artifact@v4` after
the deliberate artifact-runtime upgrade of both workflows to
`actions/upload-artifact@v7`. The assertion now pins the current runtime;
the root suite passes 1277/1277 with 27 skipped. Two host-lane tests asserted a
workspace revision for a command whose observation also covered the persistent
cache, which the documented design refuses: one fixture now declares an
execution-private cache as the production verified-input commands do, and the
other asserts that a cache-bearing build reports freshness without projecting a
workspace revision.

Confirmed pre-change source-level gaps (independent of incident causation):

- `chatgpt-backend-pool.ts`: hosted requests may wait 100 s inside the documented 120 s tunnel deadline; preparation, routing and delivery also consume headroom. Rejoin keys combine caller, command and normalized arguments, conflating retry/retrieval and deliberate new submission. The terminal response path consumes the index mapping before confirmed client delivery.
- `command-task-store.ts` and `hosted-command-index.ts`: native records retain terminal results and protect uncertain admission, but a dead task-owning backend reconciles a nonterminal run to an interrupted unknown outcome. Hosted acknowledgement is internal storage transfer, not proof of client receipt.
- `command-supervisor.ts`: loss of the private broker IPC channel aborts an active command. It records independent cleanup/non-start evidence through a protected recovery descriptor, not a durable command result independently recoverable after broker loss.
- `platform/mcp-gateway-daemon.ts` and `platform/service-replacement.ts`: the gateway owns backend/pool lifetime, and planned replacement of the gateway or of the Runtime Commands service drains its commands first. Gateway failure remains an execution failure domain; preserve the existing authenticated drain mechanism for replacement of the actual execution owner.

Implementation order (keep one authority at each boundary):

1. **P0 diagnose and reproduce:** Recover available private execution/receipt/lease records and correlated gateway, backend, supervisor, tunnel and installer lifecycle events for the incident IDs. Record process identities/generations, request/admission/queue/start/deadline, exit or signal, disconnect/revocation reason, result commit/delivery and recovery decisions. Distinguish transport failure from actual subprocess exit, and missing evidence from definite non-start. If historical data is insufficient, reproduce using a controlled long real command and capture bounded redacted events at each boundary. Do not expose private output or use IDs as metric labels.
2. **Durable lifecycle identity and delivery:** Extend the existing native task/hosted record owner, not an additional store. Persist scoped submission/idempotency keys before forwarding, separate subscription and physical run identity, reject mismatched reuse, and preserve unresolved admission fences across retention expiry. Expose non-destructive terminal retrieval by ID; do not consume on send or implicitly resubmit to retrieve. Define bounded retention, capacity/backpressure and independently authorized lookup/list/cancel. Use explicit new submission keys for intentional reruns; no automatic replay of uncertain commands.
3. **Persistent execution owner:** Move the existing scheduler, approved catalogue enforcement, task persistence, supervisor orchestration, registry proxy, workspace leases, observation and revocation ownership into one independently supervised Runtime Commands service. Gateway/backends become authorized projections; no per-workspace service, duplicate scheduler or alternate provider path. Pin execution/grant generation and enforce revocation/expiry without relying on the frontend connection. Preserve platform sandbox and process-tree semantics. Ordinary gateway/frontend replacement reconnects; execution-owner replacement drains using the existing authenticated generation-bound handshake or a separately proven safe handoff. On owner crash, reconcile protected non-start/settlement and terminal results, cancel safely if ownership cannot be recovered, and fail closed on uncertain cleanup.
4. **Canonical operations and deadlines:** Implement the target lifecycle get/result/list/cancel operations in the shared Incur catalogue and project consistently to CLI, API, MCP and Console, backed by native Tasks. Make short hosted waits return a typed durable receipt within the end-to-end response budget (initial 5–10 s target, measured with admission and delivery); status/result requests must be bounded too. Distinguish explicit cancellation from request abandonment; do not shorten actual execution deadlines, raise transport limits as a fix, or add duplicate task protocols. Keep native client capability negotiation and hosted structured non-success results.
5. **Goal and operational integration:** Persist and reconcile original admission provenance and one settlement per physical run independently of result collection. Deduplicate evidence per execution/subscription, distinguish unknown/transport error from observed failed test, preserve unaffected freshness evidence, and keep conflicting admissions and goal completion fenced until verified settlement. Update installer health/reconciliation, service readiness, authorization, Console activity, recovery diagnostics, generated operation contracts and docs; remove superseded ownership and identical-call rejoin paths on cutover.
6. **Qualification:** Implement deterministic fault injection plus real-process installed tests: initial/terminal reply loss, repeated retrieval, intentional rerun, disconnect/reconnect, gateway/frontend kill or tool refresh during long execution, planned service replacement, execution-owner crash, simultaneous authorized joins, cancellation/revocation, timeout, cleanup uncertainty, retention and capacity, foreign scope and stale grant refusal. Verify observed exit/output, one physical run per admitted execution (authorized coalescing excepted), no duplicate goal credit/replay or premature lease release. Capture measured submission/retrieval latency and run real root/full suites through the installed gateway and supported platform/client matrix. Keep diagnosis and architecture tasks open in [TODO](TODO.md) until evidence is recorded.

### Why a regression run never came back (historical investigation)

The remote Commands MCP repeatedly failed to return the regression result. The command's own budget was never the problem: `config/commands.json` gives `test` 900 000 ms, and the unconfined workspace suite finishes inside that. Three ceilings sat between the client and the result, and they compound:

1. **The client's own request deadline.** The MCP SDK's default is 60 000 ms, so a synchronous `tools/call` for the regression suite is abandoned long before the command could finish, whatever the server allows.
2. **The gateway hop's HTTP request timeout.** The backend pool's own server already sets `server.requestTimeout = 0`, because an approved command such as the full regression suite outlasts Node's 300 000 ms default. The Supergateway hop in front of it does not, so the hop is the ceiling the request actually met, and it answers `-32603` when the child goes with it.
3. **The confined command could not resolve its packages.** The Seatbelt profile denies the network except one loopback port, the registry proxy, and only the dependency-install class was granted it. The suite's dependency-closure regression runs a real `pnpm deploy`, which needs the registry, so the command could not finish and its result could not exist.

The repository's part of that is fixed: the registry boundary is now a per-command capability (`requiresPackageRegistry` in the catalogue, honoured by `commandRequiresPackageRegistry`), so the regression suite reaches the registry through the same trusted proxy the installer uses, and the `build` entry names a script the project actually has (the root `build` script builds the Console) instead of one that never existed.

What remains is the client's deadline and the hop's HTTP timeout, and neither is solved by raising a timeout. The protocol-correct answer is the native task lifecycle the server already supports (`execution: { taskSupport: "optional" }`): a client that asks for a task receives a task id in milliseconds and collects `tasks/result` when the command settles.

Qualifying that end to end against the installed gateway (2026-12-01) confirmed it. A local client reaches the gateway the way the Runtime's own adapter does -- the granted local surface (`/local/<role>/<server>/mcp`), the local key and a signed session grant in the request metadata -- and the Commands catalogue is served there with 28 tools, `test` and `build` among them. A `tools/call` for `git_status` carrying `task: { ttl }` returned a working task in 142 ms instead of blocking; `tasks/get` retrieved it, and `tasks/result` returned the command's own output (`status: "succeeded"`, `exitCode: 0`). The command ran in the admitted workspace, so the result was the repository's real state rather than a transport artifact.

Two properties of the boundary are worth stating plainly, because they are what make the lifecycle the right answer rather than a timeout bump. A task-augmented call returns before the command finishes, so the client's 60 000 ms deadline never applies to the command's duration; and the result is collected by a separate request against a task the server already owns, so the hop's 300 000 ms HTTP timeout applies to a short collection call rather than to the long command. An unbought conversation identity is refused with a diagnosable error (`requires a platform conversation identity`) -- the Commands server is conversation-scoped, and a call without one is not admitted. Qualifying the remaining unchecked items -- negotiated support, ownership, reconnect, cancellation and restart -- still needs the installed gateway.

## 8. Observability and operations

Use existing MCP spans and OpenTelemetry/OpenLIT correlation. Record command ID, provider/role/workspace context where authorized, duration, terminal outcome, exit code, timeouts, cancellation, queue time and output truncation. Metrics should cover execution counts, latency, active/queued work, denials, failures and cleanup outcomes with bounded dimensions. Do not add high-cardinality task/session IDs or arbitrary paths as metric labels.

Do not log command output, raw arguments, env or credentials by default. Command results themselves are sensitive workspace data and need the same access/retention constraints as other MCP responses.

Integrate backend configuration, applied revision, health, discovery, effective grants and disable/revoke controls with the existing MCP Console resource and authenticated Control API. Do not add a parallel dashboard or execution control plane. Reuse the existing installer, pinned pnpm toolchain, generated projections and drift checks. No runtime npx/npm fetching or provider-specific manual setup.

## 9. Integration points

Paths below are source-navigation starting points, not a mandate to create additional modules or duplicate existing owners. Inspect current files before editing.

| Area                                                     | Integration                                                                                                                                                                                                                |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| runtime/src/mcp/                                         | Register and execute declarative command tools using SDK and Execa                                                                                                                                                         |
| runtime/src/mcp/launcher.ts                              | Launch backend through existing managed path                                                                                                                                                                               |
| runtime/src/shared/tool-names.ts                         | Canonical commands server identity                                                                                                                                                                                         |
| .rulesync/mcp.jsonc                                      | One canonical backend declaration                                                                                                                                                                                          |
| .rulesync/permissions.jsonc and .rulesync/subagents/*.md | Portable and role-specific grants                                                                                                                                                                                          |
| config/execution-contract.json                           | Regenerate from canonical source, never hand-edit                                                                                                                                                                          |
| runtime/src/shared/execution-contract.ts                 | Reuse effective role/workspace contract                                                                                                                                                                                    |
| runtime/src/mcp/chatgpt-backend-pool.ts                  | Discovery, invocation, task operation authorization; task lifetime, ownership, timeouts, isolation                                                                                                                         |
| runtime/src/config/render-chatgpt-supergateway.ts        | Existing role-contracted gateway projections                                                                                                                                                                               |
| runtime/src/mcp/chatgpt-filesystem-sandbox.ts            | Reuse/generalize confinement; verify trusted executables and descendants                                                                                                                                                   |
| runtime/src/platform/                                    | Installation, health and reconciliation                                                                                                                                                                                    |
| console/ and existing Control API                        | Existing MCP resource for command availability, approval revision, effective grants, health and evidence; command definitions/permission policy remain repository-owned and read-only, not a new command-authoring product |
| tests/ and runtime/tests/                                | Behavioral, isolation, security and acceptance coverage                                                                                                                                                                    |

Do not expand the existing shell command classification/parser just to authorize fixed argv invocations. Do not duplicate an inventory in prompts, generated projections or tests. Derive role grants and provider projections from their owners.

## 10. Migration sequence and gates

1. **Qualify dependencies and requirements.** Verify the installed APIs, protocol negotiation, actual gateway and provider capabilities, command confinement and lifecycle limitations. Confirm one ownership model. Record blockers explicitly.
2. **Build narrow backend.** Validate catalogue, register strict named tools, resolve trusted argv/cwd/env, execute using Execa and return bounded results. Begin with harmless synthetic fixtures. No external ingress exposure yet.
3. **Enforce security.** Protect effective policy and live executable, bind trusted workspace/role/session, constrain descendants and credentials/network, enforce queue and output limits. Negative tests must pass before enabling any real mutation.
4. **Integrate shared gateway.** Add canonical declaration, role grants, launcher, projection and reconciliation. Verify no direct-provider backend routes. Start with explicit operator opt-in and least privilege; failure must not broaden grants.
5. **Prove native task lifecycle.** Test negotiated support, long commands, disconnect/reconnect, cancellation, task ownership, backend reaping, timeout and restart/revocation. Address capability gaps through public upstream interfaces. Do not label tasks supported based only on mocks.
6. **Operational integration.** Verify existing MCP management, health/reconciliation, telemetry, output redaction and retention. Record exact installation and rollback procedure in operational docs.
7. **Live acceptance and cutover.** Run initial real commands in an authorized test workspace, then through actual ChatGPT ingress and eligible native/browser providers. Verify denied roles/sessions. Remove only superseded paths proven redundant; retain filesystem MCP and XACPX's distinct responsibility.

Rollback: disable/revoke the commands backend through existing managed configuration, reject new submissions, cancel and reconcile outstanding tasks, preserve required diagnostic evidence, regenerate/reconcile provider projections, verify absence from discovery and denial of direct calls. No rollback to unrestricted shell or direct backend access.

## 11. Validation matrix

Use synthetic fixtures for unit tests and independent canonical-source validation for integration expectations. Avoid freezing editable command descriptions, scripts, generated artifacts or mutable inventories. Preserve security assertions, test performance thresholds and bounded execution timeouts.

### Unit and contract tests

| Case                                              | Expected evidence                                                                                                                                   |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Valid/invalid catalogue, duplicate names          | Typed valid definitions; actionable rejection                                                                                                       |
| Registration/discovery                            | Only effective named definitions visible                                                                                                            |
| Extra input, executable, argv, cwd, env overrides | Rejected before subprocess                                                                                                                          |
| Trusted executable resolution                     | Correct executable; PATH/workspace shadowing denied                                                                                                 |
| Shell interpolation                               | Literal fixed argv, no shell interpretation at entry                                                                                                |
| Exit codes and startup failure                    | Truthful distinct outcomes                                                                                                                          |
| Output bounds                                     | Bounded buffers and truthful truncation/failure                                                                                                     |
| Deadline and cancellation                         | Bounded termination and explicit status                                                                                                             |
| Env filtering                                     | No unauthorized inherited variables                                                                                                                 |
| Concurrent requests                               | One subprocess for equivalent authorized in-flight calls; independent subscriber receipts; bounded fair conflict queue and compatible parallel work |
| Configuration drift                               | Native generation/check and independent expected policy                                                                                             |

### Security acceptance (real OS subprocesses, not only mocks)

| Attempt                                                                  | Expected result                                                                                                                                                                              |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unlisted command or unknown role/workspace                               | Denied                                                                                                                                                                                       |
| Add/change argv or arbitrary execution input                             | Denied                                                                                                                                                                                       |
| Traversal, symlink or mount escape                                       | Denied                                                                                                                                                                                       |
| Replace launcher/executable or edit effective policy                     | Denied; no self-escalation on reload                                                                                                                                                         |
| Workspace is AutoDev's own checkout                                      | The installed catalogue and the installed Runtime stay unreadable and unwritable to ordinary commands; the checkout's own catalogue stays editable and takes effect through the next install |
| Read SSH/cloud/API secrets, unrelated repo or protected env              | Denied                                                                                                                                                                                       |
| Write outside workspace/approved scratch                                 | Denied                                                                                                                                                                                       |
| Access unauthorized network or host IPC                                  | Denied                                                                                                                                                                                       |
| Dependency/test descendant attempts escape                               | Denied                                                                                                                                                                                       |
| Descendant detaches into its own session                                 | Terminated with the command; not left running                                                                                                                                                |
| Registry answers with a crafted body naming another host                 | The named host is never contacted; the child's attempt to reach it is refused                                                                                                                |
| A real package manager installs through the proxy under the real profile | The package is installed from the proxy; the store and its coordination lock stay in the private cache; no other package manager is downloaded                                               |
| Shared cache or workspace cross-contamination                            | Prevented                                                                                                                                                                                    |
| Invoke from read-only, revoked or forged grant                           | Denied                                                                                                                                                                                       |
| List/read/result/cancel another session's task                           | Denied                                                                                                                                                                                       |
| Sandbox unavailable                                                      | Fail closed                                                                                                                                                                                  |

### Lifecycle acceptance

| Scenario                                                           | Expected result                                                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Short command                                                      | Actual result returned                                                                            |
| Long command beyond ordinary request deadline                      | Native task continues where negotiated                                                            |
| Client disconnect/reconnect                                        | Documented policy; authorized access only                                                         |
| Gateway session/idle timeout                                       | No premature task loss or leaked ownership                                                        |
| Backend pool sees no active tools/call                             | Running task still protected from reaping                                                         |
| Cancel/timeout                                                     | Command and descendants terminated or uncertainty explicitly surfaced                             |
| Runtime/backend crash/restart                                      | Defined termination/recovery; no false completion or replay                                       |
| Revocation or shutdown                                             | No new work; bounded cleanup                                                                      |
| Equivalent build/test from two sessions/providers                  | One observed subprocess; independently owned progress/results; no second launch                   |
| Same command after dirty/untracked/dependency input change         | Does not join older execution; fresh validation; changing inputs marked non-conclusive            |
| Non-equivalent arguments, policy, confinement or result visibility | No sharing; authorize and schedule independently                                                  |
| Joiner cancels/revokes/disconnects                                 | Other authorized subscriber continues; last subscriber cleanup verified                           |
| Queue timeout/cancellation and writer fairness                     | Bounded wait; cancelled/expired work never launches; conflicting writer not starved               |
| Scheduler crash, generation cutover, uncertain cleanup             | No conflicting launch or automatic mutation replay; independently owned outcomes/recovery visible |
| Duplicate/uncertain submission                                     | No silent duplicate mutation                                                                      |
| Excess output/expired retention                                    | Bounded storage, secure cleanup                                                                   |

### Gateway and provider acceptance

Verify real canonical projections, installer/drift detection, authentication, role-specific discovery and invocation, trusted workspace binding, tool annotations, telemetry and required/optional capability-gap behavior. Reject direct backend access, forged metadata and cross-role/session operations.

For each eligible provider below and each enrolled native desktop/IDE/CLI/web interface that consumes it, record actual discovery, allowed execution, denied unauthorized invocation, result retrieval and long-running/cancellation acceptance (or an explicit unresolved prerequisite). Test externally initiated sessions as well as Runtime-managed ones; shared harness configuration is not sufficient evidence of equivalent behavior:

- ChatGPT via the actual secure gateway ingress
- Codex
- Claude
- Antigravity
- MiniMax Code
- Copilot
- OpenCLI ChatGPT
- OpenCLI Gemini

Do not declare provider parity based on a generated configuration, mocked client, localhost probe or shared account-level plugin. Existing OpenCLI native MCP/session-binding gaps must not be bypassed.

### Concrete development acceptance

An authorized ChatGPT session should execute the named tools for dependency install, typecheck, test and lint fix in a controlled AutoDev checkout. Observe actual exit codes and bounded diagnostics; demonstrate a failing test result, cancellation of a long-running operation, and rejection of an arbitrary alternative. A read-only explorer must not execute these operations. Do not use XACPX, a manual terminal or a separate ChatGPT-specific execution backend to complete this acceptance.

Run the repository's prescribed typecheck, lint, test and relevant integration/security suites. Include whole-repository and root-scoped Knip (normal and production modes) through the live installed catalogue. Qualify the [workspace-owned validation tools](autodev-console-target-state.md#workspace-owned-validation-tools) through the `run_script` entries; demonstrate actual offline execution and nonzero exit on invalid input without host-installed linters. Record commands, outcomes, scope, observed provider identities and outstanding failures. Do not claim tests passed without execution.

## 12. Definition of done

- [x] Canonical target requirement and focused design are aligned.
- [x] Existing maintained SDK/Execa/Zod/telemetry reused; no unjustified dependency.
- [x] Official filesystem MCP retained.
- [x] Generic protected command catalogue; project scripts remain single-sourced.
- [ ] Individual strict named tools discovered and authorized via shared gateway.
- [x] Trusted executable, role, workspace, session, argv and env bound server-side.
- [x] Configuration/launcher integrity, OS descendant confinement, credential and network policies verified.
- [ ] Bounded concurrency, queue, deadline, output, result retention and cancellation requalified after the 2026-11-27 lifecycle correction.
- [ ] Native task support and gateway/backend lifetimes validated end-to-end.
- [ ] Task ownership, revocation, reconnect and restart behavior proven.
- [ ] Installer/reconciliation, rollback, health and existing Console MCP management verified.
- [ ] OpenTelemetry/OpenLIT observations correlated without sensitive output or duplicate instrumentation.
- [ ] Unit, integration, real OS security and regression tests pass against the current lifecycle implementation (previous 2026-11-26 evidence is historical).
- [ ] Actual ChatGPT development scenario passes without delegated model execution.
- [ ] Equivalent capabilities verified across eligible providers; unresolved gaps explicitly tracked.
- [x] No direct-provider, unsandboxed, generic shell or custom text-based fallback.
- [x] Superseded code and configuration removed only where actually superseded.

The checked items are proven in this repository, by executed tests and by the
real macOS sandbox -- not by a configuration review. The unchecked items are
the ones whose evidence is the installed state: the shared gateway's live
projections, the end-to-end task lifetimes across gateway and backend, the
installer's own reconciliation, the collector's actual exports, and the
provider parity run. They stay unchecked until an installed deployment
answers them.

### Evidence behind the checked items

- `pnpm typecheck`, `pnpm test` and `pnpm run test:host` pass across the
  workspace (root, core, data, console, runtime), including the Commands MCP unit, integration and
  real-OS security suites (`runtime/tests/commands-mcp.test.ts`,
  `runtime/tests/commands-mcp-integration.test.ts`).
- The confinement is proven by running commands under the real
  `sandbox-exec` profile: writes and reads outside the workspace, the
  operator's Git configuration, the sibling Runtime state and the Runtime
  home are refused; only the workspace, the private scratch and the private
  cache are writable; the only network entitlement is the registry proxy's
  own loopback port.
- The self-workspace case is proven the same way: a command whose workspace
  is AutoDev's own checkout cannot write or read the installed catalogue or
  the installed Runtime in the Runtime home, while the checkout's own
  catalogue stays editable. The effective policy is the installed copy in the
  Runtime home, which changes only through an install.
- The writable caches are isolated per workspace: the same workspace under
  another spelling shares its cache, and a different workspace never does, so
  a dependency store in one cannot poison another.
- A real dependency installation is proven against the operating system: a
  real package manager, under the real profile, installs a real package
  through the real registry proxy, and the store, the virtual store and the
  store's coordination lock all stay inside the private cache rather than in
  the operator's home.

### Descendant termination

**2026-11-27 regression (source correction, installed acceptance pending).**
Through the installed ChatGPT Commands surface, Git status succeeded (64 ms),
but typecheck returned infrastructure_error with SIGKILL after 351 ms and
test after 445 ms. The previous 250 ms sweep killed every descendant in a
different process group. pnpm explicitly uses independent process groups for
non-interactive lifecycle scripts (see [pnpm script lifecycle](https://pnpm.io/scripts)),
so this policy can kill ordinary nested validation scripts. This is the
leading explanation for the observed failures, not yet a deployed causal
reproduction.

The command's lifetime, not its process group, now defines cleanup:

- Observe OS process snapshots while the command runs, tracking live
  descendants by PID and reported start time, including known descendants
  that are reparented and their own children.
- Do not terminate normal running subprocesses merely for changing groups.
  All still inherit the unchanged mandatory Seatbelt profile.
- On cancellation, timeout or root exit, freeze and terminate the observed
  tree deepest first; await bounded cleanup before publishing the result.
  A failed host observation or cleanup is reported as infrastructure_error.
- Root exit triggers cleanup before output-stream settlement, so an observed
  child retaining inherited pipes does not prevent cleanup.

The prior macOS evidence applied to the old policy and must not be treated
as proof of the replacement. The updated real-OS tests cover cancellation,
timeout, survival of independent process groups during execution, successful
awaited detached work with cleanup of a leftover child, and a real nested
pnpm lifecycle script. Re-run these and the negative OS security suites
through an operator-qualified install before marking acceptance complete.
A child that forks and is reparented entirely between snapshots remains
undiscoverable by the ps-based observer; PID/start-time checks reduce but
cannot eliminate PID-reuse races. These residuals remain open; the
mandatory Seatbelt boundary is unchanged.

The same live test run failed the instruction-copy test before termination.
That test read all tracked files, including the protected .codex/config.toml.
The source now checks exact byte length and regular-file status before
reading candidate duplicates; it does not skip a same-sized protected file
or relax the sandbox. Re-run to verify this independent hypothesis.

### Cleanup budget exhaustion (2026-11-28; source implemented)

The ordinary observation budget could expire after freezing descendants
but before entering the termination phase. A final bounded emergency
sweep now observes current identities, attempts deepest-first termination,
and verifies the remaining live set even after the ordinary budget expires.
An earlier observation failure remains an uncertain outcome even if the
sweep succeeds; a failed emergency snapshot never authorizes signaling
cached numeric PIDs. Three deterministic fault-injection regressions cover
budget exhaustion, a replaced PID and unavailable emergency inspection.
The injected host adapter permits deterministic time and process snapshots
without signaling actual processes in these tests. This reduces the risk
of stopped descendants after an exhausted cleanup budget, but cannot run
after SIGKILL of the broker itself. No new native privilege or independent
supervisor has been introduced. Full test execution remains blocked by
the installed unrecorded recovery guard.

### Asynchronous process observation and native tracking qualification

**2026-11-27 follow-up (source implemented; installed acceptance pending).**
The process observer now uses a single in-flight asynchronous OS snapshot
instead of blocking the broker with synchronous `ps` calls. Each snapshot
has a one-second timeout and cleanup has a five-second ordinary observation
budget (plus at most one already-started snapshot, a bounded emergency
sweep of two snapshots and one short pause, and output settlement grace).
Malformed snapshots fail closed. The ownership ledger preserves zombie
ancestry without signaling zombies, tracks observed children across
reparenting, and discovers previously unseen members of the independent
root group only while a matching known member anchors that group. It never
adopts a vanished group merely because its number reappears. The executor
requires the direct-child exit event before releasing its lease and uses
the direct ChildProcess handle for last-resort root termination rather than
signaling a potentially reused process group.

Native tracking was investigated against upstream Apple sources. XNU's
[event.h](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/event.h)
states that recursive NOTE_TRACK/NOTE_CHILD support was removed in macOS
10.5 and that NOTE_FORK does not deliver the new child's PID. Thus kqueue
fork notifications alone cannot supply lossless subtree ownership.
[Endpoint Security](https://developer.apple.com/documentation/endpointsecurity)
exposes fork events, but its descendant client requires the Endpoint
Security entitlement. Do not require that entitlement or expand broker
privileges for this migration. Apple's
[libproc interface](https://github.com/apple-oss-distributions/xnu/blob/main/libsyscall/wrappers/libproc/libproc.h)
and [unique process identifiers](https://github.com/apple/darwin-xnu/blob/main/bsd/sys/proc_info.h)
are candidates for a future reviewed native identity probe, not evidence
of atomic identity-checked signaling or complete fork tracking. Qualify
availability and deployment on the actual supported macOS SDK before
introducing a native component. The ps-based observer still has same-second
PID reuse and snapshot-to-signal races and can miss fully orphaned children
without a surviving ownership anchor; Seatbelt confinement is unchanged.

Four deterministic ledger regressions passed on a checksum-matched
isolated Linux copy (malformed snapshots, zombie ancestry/reparenting,
anchored group discovery, and identity/group reuse). Two isolated real
process smoke tests also passed (normal completion with observed orphan
cleanup and preservation of unrelated processes, and cancellation of the
root and both process groups). This is not macOS Seatbelt or installed
gateway acceptance. The installed Commands interface still refuses Git
status because the workspace lease is held. The current real macOS and
cross-provider regression suites must run after operator-qualified recovery
and deployment.

### Task recovery in surviving backends (2026-12-08)

A Commands backend can outlive another backend that owns a retained task. Task records now reconcile on authorized lookup and listing as well as at store startup. A dead task owner is not proof of successful command completion or subprocess cleanup: the task reports an interrupted, unknown outcome without replay, and the independent command recovery guard remains responsible for verified settlement and conflict admission. Recovery serializes competing observations using the existing directory lease and re-reads the record after detecting owner death, preserving terminal results published just before exit. A real-process regression starts a sibling while the owner is alive, kills the owner, and verifies lookup, listing, repeat result retrieval, scope isolation and persistence without restarting the sibling. New task records also retain the OS-observed backend start identity when available; task and command-guard recovery now use one process-liveness predicate. A reused PID with a different observed start is not the prior owner. Older records and unavailable process observations remain conservative. A native-host regression models a reused live PID and verifies that only the prior identity is interrupted. Installed gateway/host recovery and native-host PID-reuse qualification remain open.

### Bounded output settlement and task ownership

**2026-11-27 follow-up (source implemented; live acceptance pending).**
The independent executor bounds the wait for subprocess output settlement to one second
after its process-tree cleanup. A descendant missed by the observer can
retain inherited output descriptors after root exit. When the grace expires,
the executor closes its read streams, reports an infrastructure error with
truncated output, and notifies admission to retain the workspace lease.
This bounds the caller's wait without claiming that a missed descendant was
terminated. Successful settlement preserves actual output and exit status.

The durable task store validates its generated 32-character hexadecimal
task IDs before resolving record paths, checks that the on-disk ID matches
the filename, and restricts mutation to the store instance that created
the invocation. A sibling backend can read authorized retained results but
cannot claim to have cancelled another backend's running command.
Cancellation re-reads and re-authorizes the record after awaiting cleanup;
it cannot overwrite a terminal state or resurrect an expired task. The
server refuses to acknowledge cancellation when the command is not active
locally or cleanup is uncertain, records interrupted admissions as failed,
and preserves the existing fail-closed lease behavior.

Regression fixtures cover traversal across task scopes, sibling mutation,
terminal-state races during cancellation, and successful cleanup of an
observed detached descendant retaining inherited output pipes. Language
server diagnostics report zero errors in the five affected TypeScript
files. The installed Commands interface refused Git status with
`Workspace already has an active command.` before and after this pass.
No lease was forcibly released. The current test suite and macOS/gateway
acceptance remain pending, as does stronger event-driven process identity
and orphan tracking.

### The network boundary, proved against the operating system

The profile names the one network peer a dependency install may reach: the
registry proxy's own loopback port. A profile that only says so is a claim
rather than a boundary, so the boundary is exercised against the real
operating system (`runtime/tests/command-network-boundary.test.ts`): a
confined command that is not a dependency install is refused by the
operating system when it opens a connection to an unapproved loopback peer; a
dependency install reaches the registry proxy's port; and the same dependency
install is refused by the unapproved peer. The test was shown able to go red:
widening the profile to allow every network peer fails it.

### A hostile registry, proved against the operating system

The registry is the one party that answers the package manager with a body it
chose, and that body names the tarball the child downloads. A registry that
answers maliciously could therefore point the child at a host of its own
choosing, so the question is what stands between that body and the child.

Two things do. The proxy fetches only the approved registry and serves only
what it fetched itself: a URL named by the body is never fetched. And the
confined child may open exactly one network peer, the proxy's own port.

That is exercised against the real operating system
(`runtime/tests/command-registry-hostile.test.ts`). The approved registry
answers with a crafted body naming a tarball on a second loopback host, and a
second version carrying credentials. The test shows that the proxy does not
impersonate the host it cannot reach, that it does not turn the credentialed
URL into one of its own, and that it forwards no credential of its own to the
registry. The confined child's attempt to reach the host the body named is
refused by the operating system, and that host is never contacted: it accepts
no connection beyond the deliberate control and serves no request at all.

The control matters: the same peer answers the identical connection without
any confinement, so the refusal is the boundary at work rather than a host
that was never listening. The test was shown able to go red: dropping the
proxy's origin and credential checks makes it fail on the rewritten URL.

What remains open is not the proxy's behaviour against a crafted body but the
installed path: that a real dependency installation reaches the permitted
upstream registry through the whole production gateway, backend and command
sandbox configuration, which needs the deployed services. The source-side
half of that is proved in the next section.

### A lease that outlived the server that took it

**2026-11-27 follow-up (source implemented; acceptance pending).** A dead
broker and root PID do not establish that detached descendants have exited.
The lease now records explicit settlement immediately before removal, only
after the executor's cleanup completes without observed failure. The same
workspace stays closed if the executor cannot verify cleanup; the broker
closes its descriptor but leaves the durable lease unsettled.

**Recovery evidence durability (2026-11-28; source implemented):** Each
holder, command PID and settlement transition now checks the entire write
and synchronizes the open file before proceeding. Settlement evidence is
written on the original descriptor, never a replacement file. A missing
or replaced guard, changed state directory, or failed write/sync/removal
is an explicit settlement error, not a successful release. The shared
scheduler quarantines conflicting work after such an error. Regression
fixtures cover replacement, disappearance, directory relocation and
actual scheduler admission after settlement failure. File synchronization
does not close the spawn-to-record crash window, establish power-loss
durability of directory entries, or recover descendants after an abrupt
broker death. The installed guard has again refused typecheck with
unrecorded settlement; its current private process evidence has not been
observed. Full execution of these regressions remains blocked.

Automatic reclaim requires a readable settled record, a dead holder, and
no live recorded root. An unsettled record remains unverifiable even
after both PIDs disappear. A prior-format record without settlement proof
also fails closed. A command cancelled before launch does not spawn a
process; failure to record a newly launched PID triggers cleanup before
returning an infrastructure error.

Use `autodev lease list` to inspect the holder and root. If an unsettled lease
remains, stop its broker, confirm the workspace and descendants are idle,
then use `autodev lease release <workspace-key> --force`. A live holder
cannot be overridden. Do not treat a dead root as proof of cleanup.

The lease tests now require settlement for automatic reclaim and cover
unverified cleanup, broker exit, and explicit operator recovery. The
executor regression tests cover pre-cancelled invocation and failed PID
registration. These changes still require execution on the qualified host;
the previous successful lease suites are historical evidence, not proof
of this revision. Snapshot observation still has the residual described
under Descendant termination.

### Independent command supervision (2026-11-29; source implemented)

The gateway remains the single admission, scheduling, and subscriber owner.
Actual execution, output capture, timeouts, and descendant cleanup now live
in a private per-execution Node supervisor in a separate process session,
started from the serving physical Runtime generation. The supervisor
receives a minimal environment, a private IPC channel, and (for mutations)
the original protected recovery inode. The broker prepares the exact
approved Seatbelt invocation and durably registers the supervisor before
sending start. Registration rechecks the state-directory and guard
identity. The supervisor does not resolve commands, open or unlink guards
by path, or expose another agent-facing protocol.

The prepared marker proves that a dead broker without a registered
supervisor never sent start. Loss of IPC before accepting start records
explicit non-start evidence, including disconnect before initialization.
Loss of IPC during execution triggers bounded cancellation and descendant
cleanup, including tracked detached descendants. The supervisor appends
and syncs verified settlement on the inherited descriptor; both writers
use exclusive creation and append-only synchronized transitions. Independent
proof remains valid after a broker reply timeout. The confined command's
stdio explicitly excludes both private descriptors. Automatic reclaim
requires valid proof and that the relevant recorded processes are gone.
Legacy, unreadable, and unverified records remain fail-closed. Normal
cancellation uses IPC so a live broker receives the actual outcome; a
missing response is not success. The operator listing distinguishes the
supervisor PID from a prior-format command PID.

The installation materializer includes both the supervisor and shared
record writer. Regression fixtures cover a real broker SIGKILL with
ordinary and detached Seatbelt-confined descendants, verified automatic
reclaim, descriptor isolation, refusal to start after failed registration,
prepared-but-abandoned guards, pre-launch IPC disconnect, late settlement
in both record orders, legacy/ambiguous denial and replacement protection.
Existing unrecorded guards predate this protocol and cannot be certified
retroactively. Live typecheck remains blocked by one such guard; source
diagnostics are not executed acceptance.

This is independent supervision, not a kernel-enforced lossless descendant
container. A forced kill of the supervisor itself, incomplete acquisition
record, unobservable fully escaped descendants or invalid record may still
require operator reconciliation. Do not kill the supervisor merely because
the broker is gone: it owns cleanup. Never signal reused PIDs or remove a
guard by age alone. File fsync does not establish power-loss durability of
directory entries. Actual macOS crash, confinement, launchd generation
transition, and full-suite acceptance remain required before deployment.

### Lease recovery diagnostics and serialization

**2026-11-27 follow-up (source implemented; installed acceptance pending).**
The installed Commands interface still refuses Git status with
`Workspace already has an active command.` The private run directory is
not readable through the agent's authorized filesystem tools, so this
observation does not identify the actual lease holder or establish that
the workspace is idle.

The operator listing now reports explicit settlement state (settled,
uncertain, unrecorded or unreadable) alongside holder and root liveness.
Uncertain cleanup writes a durable diagnostic marker but never authorizes
reclaim. Admission distinguishes that condition from a live holder or
unavailable lease without exposing private paths or command output.
Lease keys are validated without lossy rewriting; lease reads are bounded,
descriptor-based, nonblocking, no-follow and require a private regular file
owned by the operator. Partial records, symlinks and oversized records
cannot authorize deletion.

Automatic and operator recovery now share an exclusive per-lease recovery
guard. Revalidate the observed record and both process identities after
acquiring it, then remove the lock. This serializes cooperating recovery
attempts so a slower reclaimer cannot unlink a newly acquired lease.
Even explicit force refuses a live recorded root or holder.

Run `pnpm autodev -- lease list` from the repository to inspect the current
state home and lease key. Only after verifying the workspace and its
descendants are idle may the operator release an unsettled readable lease
with `pnpm autodev -- lease release <workspace-key> --force`. An interrupted
recovery may leave an empty `command-<workspace-key>.lock.recovery` directory
in the reported run directory. That guard blocks further recovery, not
normal acquisition if the lease is absent. After quiescing all Commands
brokers and confirming no recovery is in progress, the operator may remove
only that empty guard directory with `rmdir` and reassess the lease. Never
remove a live lease or a recovery guard based on age alone.

Regression fixtures cover retained uncertainty, refusal to force-release
a live root, exact key handling, unsafe and partial records, and competing
recovery admission. Current macOS and installed gateway acceptance remain
pending; no live lease was modified or force-released.

### A real dependency installation, proved against the operating system

The proxy's behaviour and the sandbox's network boundary are necessary but not
sufficient: a package manager is configured through environment variables,
and it reads those from a namespace of its own. The installation path is
therefore exercised end to end
(`runtime/tests/command-dependency-install.test.ts`) — the catalogue's own
`pnpm install --no-frozen-lockfile`, the real executor, the real registry
proxy, the real Seatbelt profile, a real package manager, and a registry
fixture that answers with a real tarball.

That run found three defects, each of which made the confined install reach
something it must never reach.

**A package manager reads its settings from its own namespace.** pnpm reads
`pnpm_config_*` and ignores npm's `npm_config_*` entirely. The registry and
the store were written in npm's namespace alone, so the confined install used
the public registry and the operator's home. The settings are now written in
the namespace of the approved executable, with npm's written alongside it
because that is the convention the other Node package managers follow.

**The package manager that runs is the approved one, in the version the
workspace names.** A workspace that pins a different `packageManager` version
made the install download that version and run it instead, so pnpm's own
`manage_package_manager_versions` setting is off. The version is chosen from
the copies the operator's pnpm already holds in
`$PNPM_HOME/package-manager-store`, and every pnpm command and its children
use it (`command-pnpm-version.ts`). Installing with another version leaves
state the named one refuses, so an install whose exact version is neither held
nor the operator's own pnpm returns `startup_failure` before it changes
anything or is recorded as incomplete; running `pnpm --version` in the
workspace from a terminal makes pnpm fetch it. Other commands then use the
operator's pnpm. As in pnpm, `devEngines.packageManager` decides instead of
`packageManager` when it is present, and its `warn` and `ignore` modes require
no version. A range there names no copy to run, so the operator's pnpm is used
and an install is refused when it is outside the range. A command without the registry also sets pnpm's `pmOnFail` to
`ignore`: pnpm otherwise looks up the version it runs to record it in the
lockfile, and would wait for a registry it cannot reach.

**The store's coordination lock has to be somewhere the command may write.**
pnpm keeps the locks that coordinate the processes sharing a store outside the
store, in a per-user directory that is `$XDG_RUNTIME_DIR` when that variable
names an absolute directory the user owns, can write to and search, and no
other user can write to — and `/tmp` otherwise. The profile grants writes
only inside the workspace, the scratch and the cache, so a lock in `/tmp`
cannot be created at all, and every store-touching command failed with
`ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`. The executor now points
`XDG_RUNTIME_DIR` at the private cache, which satisfies the upstream
conditions exactly and is the same directory that holds the store the lock
coordinates.

The test was shown able to go red for each of the three. Dropping
`XDG_RUNTIME_DIR` fails the install with the lock error above; writing the
registry only in npm's namespace fails it with a network error, because the
confined child cannot reach the public registry at all; and dropping the
self-management setting makes the install fetch the pinned package manager.

What the run proves is the source-side path: a real package manager, in the
real sandbox, installs a real package from the proxy, and the store, its
virtual store and its coordination lock all stay inside the private cache
rather than in the operator's home. What it does not prove is the installed
path through the production gateway, backend and command configuration, which
still needs the deployed services.

## 13. Open decisions and known blockers

- **Installed and hosted native Tasks acceptance.** The unpatched Supergateway 4.5.0 still strips the Tasks capability during combined initialization and has no task-method routing (checked in `dist/lib/combinedServers.js` on 2026-12-18, when the patch was rebased onto it). The pinned patch passes Tasks through to exactly one advertising member in the negotiated 2025-11-25 protocol; if ownership is ambiguous, Tasks are not advertised and task-augmented calls are refused. AutoDev's Commands pool remains the only task authority. Retire the patch when an upstream release provides equivalent behavior. After install, run `pnpm autodev -- gateway check-tasks`, then verify a long command in ordinary ChatGPT using native task creation and result retrieval across the hosted deadline. No timeout increase, text-job tool, backend fan-out, or alternate executor satisfies this gate.
- In-flight coalescing and conflict-aware scheduling are implemented in
  source, but are **not qualified for cutover**. The gateway now owns a single
  Commands scheduler, connecting admitted SDK frontends through linked
  in-memory transports. Each frontend retains its own authorization and
  task lifecycle. The scheduler owns bounded FIFO admission, compatible
  in-flight subscriptions, independent cancellation, deadlines, and durable
  execution recovery guards. Read-only Git inspections have separately
  confined no-write profiles. The proposed catalogue opts tests,
  typechecking, lint and static analysis into verified-input sharing; it does
  not change the installed catalogue until the next install.
  Builds remain exclusive workspace mutations. When a build runs for an
  active ChatGPT goal, Commands measures inputs before and after execution
  so a stable build can supply verification evidence. It runs a separate
  process for every request. The catalogue rejects sharing workspace
  mutations, Git commands and dependency installations.
  Input observation is conservative: it reads bounded workspace, scratch
  and cache content through the command's confinement, includes file identity
  and metadata, and checks the approved execution semantics. Uncovered links,
  unavailable observations or changed inputs prevent reuse; completed
  results are never cached. Unlisted generated outputs, large dependency
  stores, and concurrent edits may make real workloads ineligible. A command
  may exclude only exact outputs declared in its approved definition; their
  parent directories and target types remain checked while every other input
  stays covered. Qualification
  must measure actual joins, not merely mock equivalent requests.
  Separate scheduling events and wait metrics are emitted through the
  existing OTel owner. Native task records and requested MCP progress
  notifications distinguish waiting for admission, executing, and following
  an equivalent in-flight execution without disclosing another subscriber's
  identity or output. Staged gateway preflight constructs the same shared
  scheduler as the serving gateway. The existing private gateway observation
  ledger, authenticated `get-mcp-runtime` response and Console MCP view
  now carry scheduler-owned active execution/subscriber, queue, join, attempt
  and in-memory quarantine counts. Stale or stopped observations are
  unavailable, not zero; no new task control plane is introduced. Regression
  sources cover these projections, coalescing, cancellation, queueing,
  freshness, independent SDK clients, and durable task phase/terminal status.
  After the operator reconciled the orphaned command, full root and workspace
  typechecks succeeded through the live Commands MCP (exit 0); freshness
  remained unverified. The live test request reached the pool's fixed 60-second
  timeout. The pool now derives ordinary Commands and pinned task-result
  transport budgets from the trusted registered catalogue definition, plus
  bounded settlement allowance; other tools and task creation retain their
  existing deadlines. Unverified observations now return a bounded reason,
  and an unsuccessful start observation skips the unnecessary end scan.
  Real-workspace joins, full tests, installed Console evidence and upstream
  transport/client timeout qualification remain open. Actual XACPX tools
  were listed, but scoped invocation still exited with code 2.
  Supergateway 4.3.0's upstream documentation still excludes combined-server
  Tasks; an upgrade alone is not a lifecycle fix.
  Gateway shutdown now closes the shared scheduler at the first stop
  signal, concurrently with transport shutdown, rather than waiting for
  Supergateway to exit. Admission stays closed; queued and joined
  subscribers detach, the last subscriber aborts its execution, and
  shutdown awaits both execution settlement and outstanding input
  observations. Recovery guards remain held until verified settlement;
  forced termination or uncertain cleanup still requires reconciliation.
  Regression coverage exercises shutdown with an active shared execution,
  queued work, a pending join observation, and repeated stop signals.
  Following the successful reinstall, native XACPX task listing,
  delegation creation and terminal task watch worked. The explorer returned
  an Antigravity quota warning but was marked completed. The ACP manager
  now rejects that specific quota-only response and non-completing ACP
  stop reasons, preserving partial work and using canonical inferred
  cooldown policy for the quota warning. See
  [delegation architecture](xacpx-subagent-delegation.md). Source regression
  coverage exists; live classification and real-workspace command joins
  still require qualification. Typecheck again encountered
  an unrecorded recovery guard. The shutdown ordering fix addresses a
  source-level risk, not a proven cause of that particular guard.
  The lease CLI inspects both state roots. Reconcile live recovery state
  before reinstalling; never infer settlement from an empty listing or
  delete an uncertain guard. Retain the old deployment until the new
  catalogue is explicitly approved and the end-to-end checks pass.
- Trusted external conversation-to-role/workspace/session binding and cross-session task ownership require live acceptance.
- Backend pool idle reaping still needs qualification. The backend's own task
  store now has durable retention and restart semantics; what remains open is
  the pool's cross-conversation ownership of tasks it forwards.
- Descendant termination on macOS is now proven against the real operating
  system, including a descendant that detached into its own session (see
  "Descendant termination" in section 12), and the network boundary is proven
  the same way (see "The network boundary, proved against the operating
  system" in section 12). A registry that answers with a crafted body is now
  exercised the same way as well: it cannot steer the confined child off the
  proxy and the host it names is never contacted (see "A hostile registry,
  proved against the operating system" in section 12). A real package
  manager now installs a real package through the proxy under the real
  profile, with the store and its lock in the private cache (see "A real
  dependency installation, proved against the operating system" in section
  12). What still needs a real run is the installed path: that a real
  dependency installation reaches the permitted upstream registry through the
  whole production gateway, backend and command sandbox configuration.
- The exact catalogue location/schema, initial grants, execution budgets and
  network policy are decided in the implementation: the catalogue is
  `config/commands.json` in the checkout and the installed copy is
  `<Runtime home>/config/commands.json`; the grants come from the canonical
  role contract; the budgets are the catalogue's own `timeoutMs` and
  concurrency classes; and the network policy is the registry proxy's single
  loopback port.

### The workspace is AutoDev's own source checkout

This case is designed for, not left to chance, and it is enforced rather
than documented:

- **The checkout is the source, the install is the switch.**
  `config/commands.json` in the checkout is editable by the agent it
  authorizes, and that is intended: AutoDev develops itself. The Commands
  MCP only ever reads the installed copy in the Runtime home
  (`runtime/src/mcp/commands-main.ts`, `installedCataloguePath`), and it
  refuses to start when that copy would live inside the workspace it serves
  -- including through a symlinked spelling of the directory or the file --
  so a live edit never changes a running grant.
- **Installing is not gated.** Every install, including an agent-run
  `install:autodev`, installs the checkout's catalogue at activation
  (`runtime/src/platform/command-catalogue-install.ts`); there is no
  approval digest or operator-only flag.
- **The effective policy is outside the workspace.**
  The installed Runtime and the installed catalogue live in the Runtime home,
  and the Seatbelt profile denies ordinary commands reads and writes there
  except for the two private writable roots. A command confined in AutoDev's
  own checkout can edit the checkout's catalogue but cannot write, read or
  replace the installed catalogue or the installed Runtime; the real-OS test
  "a command in AutoDev's own checkout cannot change the effective policy"
  proves exactly that against the real sandbox.
- **What an install means.** The installer runs from the checkout, so an
  agent that edits the Runtime's source or catalogue changes what the next
  install installs. The installed copy only separates a live edit from an
  installed revision; it is not a review of the checkout's source.

Until these gates pass, the command capability is proposed, not production-ready.

### Shared observed executor launch gate

Commands and ACP supervisors use the same trusted Node gate and process
ledger. The gate starts in its own process group with an empty environment
and a private launch descriptor, not provider or workspace-controlled code.
Only after root PID/start identity and group ownership are observed may the
supervisor send a complete bounded launch record. POSIX exec replaces the
gate with the original executable in the same PID, preserving the approved
argv, cwd, environment and sandbox. Output pipes are placed in blocking
mode before exec; redirected files and ignored output descriptors remain
valid synchronous streams. No shell, supervisor IPC or recovery
descriptor reaches the payload. Missing/incomplete launch records cannot
execute work. The supervisor may retry initial snapshots before release;
observation errors after release still require verified settlement or a
retained recovery guard. This addresses the short-lived-root observation
race, not the inherent inability of periodic snapshots to prove ownership
of arbitrary descendants escaping between observations. Existing leases
are never retroactively certified by installing this change.

The independently supervised Commands path uses the direct Node child
handle for its private launch descriptor, bounded output streams and
identity-checked cleanup; it does not invoke Execa's numeric process-group
kill fallback. Ordinary short-lived Runtime subprocesses continue to use
the existing Execa runner. Regression tests cover the real exec gate,
literal arguments, environment forwarding, initial observation retries,
cancellation and incomplete launch records. macOS installed qualification
remains required.

### Infrastructure reliability, focused validation, and observability (2026-12-05)

- **Focused regression test commands:** superseded on 2026-12-07 by the consolidated `test` command and its shared selectors ([§4](#4-declarative-catalogue-and-tool-interface)); `test_workspace`, `test_file`, `test_file_name`, `scripts/run-focused-test.ts` and `assertConfinedCommandArguments` were removed.
- **Live progress and timeout output preservation:** `command-supervisor.ts` emits throttled progress IPC (`elapsedMs`, `stdoutBytes`, `stderrBytes`, `lastActivityAt`, `latestOutput`, `rootPid`, `descendantCount`, `possiblyStalled`), preserves UTF-8 boundaries and omitted-byte counts on bounded output, and keeps captured stdout/stderr on settlement-grace or cleanup failures. `command-scheduler.ts` preserves real captured output when a command times out or cancels after launch instead of replacing it with a generic subscription-ended message, and exposes bounded `activeCommands` (`commandId`, `phase`, `elapsedMs`, `subscribers`, `possiblyStalled`) on `CommandScheduler.snapshot()` for Console `/mcps`.
- **Task store retention and hosted recovery:** `DurableCommandTaskStore` retains up to 64 tasks for up to 15 minutes, evicting the oldest already-delivered terminal record when capacity is reached so routine short inspections (such as repeated `git_status` calls) cannot crowd out active or uncollected tasks, and ensures `interruptedResult` carries valid `commandResultSchema` structured content and emits task status notifications. The gateway pool binds caller submission keys to canonical request digests, deduplicates concurrent first submissions, and persists write-ahead admission, exact terminal-result cache through published expiry, and uncertain-settlement fences. Terminal outcomes stay in `DurableCommandTaskStore` and its bounded recovery cache. Repeated keys return the original running receipt while active, the retained terminal result when available, or a typed uncertainty/expiry receipt when unavailable; they never start a second run. Callers can still collect a retained result through `execution_result` or `tasks/result`.
- **Trustworthy input-freshness verification:** `command-input-revision.ts` shares one physical workspace digest cache across standard and goal budgets, merges entries across differing exclusion sets instead of discarding them, persists cache progress on `recheck` races, enforces deadlines inside hashing and recheck loops, clamps counter bounds against concurrent-reader drift, and preserves `input_changed` + `inputClass` when a bounded retry hits `observation_timeout`. `config/commands.json` declares all `tsconfig.tsbuildinfo` outputs on `typecheck` and isolates `.cocoindex_code` on verified-input validation commands. `command-scheduler.ts` separates post-run input observation cancellation from the command's execution deadline. OpenTelemetry records `autodev.command.input_observations` and `autodev.command.input_observation.duration` with bounded enum dimensions only.

### Durable ChatGPT goal continuation after delegated work (2026-12-08)

- **Incident (live, ChatGPT goal conversation):** the original native turn ended 13:11:55Z while a delegated task was still running; the tab navigated to a different conversation at 13:28:21Z and the child settled at 13:38:24Z. No durable pending-turn obligation existed, so nothing resumed the goal. At 14:26:41Z three enrollments were revoked within 88 ms because tab observations were missing, and delegated deliverable evidence was omitted from the observed-progress count.
- **Source changes:** persisted continuation obligation and wait/recovery state (`chatgpt-goals.ts`, `chatgpt-browser-turns.ts`, `chatgpt-browser-enrollments.ts`); delegated-deliverable evidence reconciled into the goal before accounting and counted by `countObservedProgress`; trustworthy conversation-to-tab identity with ambiguous-delivery fences retained; transient or prolonged tab/bridge absence no longer revokes the enrollment. Absence beyond the 5-minute recovery window now records a `transport_suspended` liveness (overdue, operator-visible) while capped-backoff recovery continues and the original tab re-verifies automatically on return. Definite tab closure and confirmed refusal still record `transport_unavailable`.
- **Source test evidence (not live):** `runtime/tests/chatgpt-browser-continuation.test.ts` (22 pass) covers recovery after reopen, wrong-tab refusal, human pause during recovery, and return after the window without revocation; `runtime/tests/chatgpt-goals.test.ts` covers obligation persistence and progress accounting. Fake-driver tests only; they are not installed-Runtime or native-client evidence.
- **Unmet live gates:** installed Runtime with this build, a real ChatGPT conversation whose turn ends before a delegated child settles, navigating away and back after >5 minutes, Runtime/Router restart during the wait, and exactly-once native follow-up. Status: unavailable until qualified.

### Hosted command admission saturation (2026-12-30)

- The retained hosted recovery index previously counted every permanent uncertain fence against its 64-entry admission limit. Read-only source decoding of one actual saturated index found 64 expired uncertain identities, all with expired native-result and submission deadlines, and no evictable verified settlement. A private exact index copy reproduced the original `Hosted command recovery retention capacity reached` refusal.
- Source separates unresolved execution from retained identity history. A newly admitted submission reserves a durable slot (4,096 total per scope), unresolved active/recent entries remain limited to 64, and byte capacity remains bounded at 128 MiB. Proven terminal bindings are not evicted before their binding expiry; expired uncertain fences are retained with exact keys, rather than counted as active admissions or deleted. No missing native-result deadline is interpreted as expired. Existing independent physical cleanup guards still govern actual subprocess launch.
- Native scheduler proof of no physical subprocess launch is carried in trusted terminal-result metadata with verified cleanup and unchanged workspace effects; a native task admission is not misreported as absent. Unknown infrastructure failures remain fenced. Older 64-entry readers fail closed on a larger index; safe rollback requires a reader that retains the full expanded index, not a destructive downgrade. Installed qualification must test safe activation and rollback, source-proven vs physically blocked fresh checks, bounded bytes and receipt delivery, and exact-key recovery.
