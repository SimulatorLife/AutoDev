# Local AI and provider setup

> **MCP access goes through the shared gateway.** Every client entry (`run-autodev-mcp.sh <server>`) starts the gateway client, which admits the directory the client was launched in (any project directory; never the home directory or AutoDev configuration) and relays to the role's surface on the [mandatory shared MCP gateway](autodev-console-target-state.md#mandatory-shared-mcp-gateway). A client keeps its MCP connection across gateway restarts: when the gateway answers a call with `404` because it no longer knows the session, the gateway client resolves the gateway again, replays the client's initialization and resends the call on the new session, so a desktop app does not need restarting after `install:autodev`. The `playtest` server is not registered globally for Claude Code, Copilot or Antigravity: it serves one Playtesting run from the context the Runtime hands its launcher, so `.rulesync/mcp.jsonc` removes it (`"playtest": null`) from those clients' blocks, and Codex keeps it disabled until a run enables it for its role. Backends run only inside the gateway, confined to that workspace; no directory needs registering, and the optional ChatGPT tunnel is not a prerequisite. Where sections below describe a server's launch or configuration, that is how the gateway runs it, not a direct client path. References to native Codex spawn tools, code-mode spawn or the removed Codex-tools bridge describe pre-ACP behavior. Subagent delegation uses the [single XACPX MCP interface](autodev-console-target-state.md#cross-provider-agent-delegation-contract) through the gateway.

> This is an operational/current-state runbook. The canonical future ownership and AutoDev Console target live in [`docs/autodev-console-target-state.md`](autodev-console-target-state.md).

**JavaScript prerequisite:** install standalone pnpm at the version specified
by `packageManager` in `package.json`, then use
`pnpm runtime set node "$(cat .node-version)" -g` from the repository root to provision Node
without npm, npx, NVM, or Corepack. The repository's `.node-version` is
understood by pnpm's `node` shim. Keep `PNPM_HOME/bin` on PATH
(`~/Library/pnpm/bin` on macOS). The installer does not edit `.zprofile`.

**Managed agent toolchain:** every AutoDev-managed process resolves one
Node/pnpm pair (`runtime/src/shared/managed-toolchain.ts`): Node is the
Runtime's own pinned binary, and pnpm is `$PNPM_HOME/bin/pnpm` (or the
platform default). Commands MCP executes those two directly. ACP providers,
XACPX workers, provider CLIs and playtest analysts get them at the front of
PATH through one content-addressed directory under the AutoDev run directory
(`toolchain/<digest>/bin`) that holds only `node`, `pnpm` and `pnpx`, so agents
never inherit other globally installed CLIs from the pnpm home. The install
check (`ok managed toolchain ...`) and the MCP gateway's startup preflight
report a Node outside `engines.node`, a missing pnpm, an unpublishable
directory or a pnpm that differs from `packageManager`, each with its fix.

Where this file describes transitional inputs, do not treat them as a competing long-term source of truth; RuleSync is the target canonical source for every agent-facing configuration surface it natively supports. Roles are RuleSync subagent files under `.rulesync/subagents/`.

The `scripts/` tree is the tracked home for the reusable local installation and lifecycle tooling. It includes provider proxies/routers, Codex role and model configuration, launch agents, installation/ensure scripts, and provider health checks.

## Consumer configuration and onboarding boundary

Follow the [root README](../README.md) for the first-use onboarding path and persistent consumer configuration reference under `$AUTODEV_HOME/config/` (`consumer.json`, `workspaces.json`, `weights.json`, `validation-profiles.json`). The runbook sections below document host services, ports, environment variables, secret storage and OpenLIT telemetry setup. Consumer-owned project commands are kept distinct from AutoDev's own pnpm toolchain via approved profiles in [`config/commands.json`](../config/commands.json).

## Installation

AutoDev runs the installer and its Runtime imports directly with Node.js type
stripping. The repository check, installer, and `install.sh --check` all use
the root manifest's `engines.node` range. LaunchAgents pin a supported Node
executable after resolving the pnpm shim from the AutoDev repository, so
their runtime selection is independent of launchd's working directory. The
TypeScript check enforces `erasableSyntaxOnly` for the installer and managed
services. It runs the TypeScript 7 native compiler. The root and the Runtime
also install TypeScript 6.0.3, because the ESLint TypeScript stack and the
Runtime's AST import resolve `typescript` by name and need its classic
JavaScript API. Run these checks before installing.

A dependency more than one workspace declares states its version once, in the
catalog in `pnpm-workspace.yaml`, and each workspace's manifest reads it from
there with `catalog:`. Change a shared version in the catalog, not in a
manifest: two manifests that each state a shared version can drift apart, and
nothing reports the drift until the two disagree at install time. A manifest
keeps a `workspace:*` specifier for the repository's own packages, because the
workspace is already that version.

```bash
pnpm run typecheck
pnpm autodev -- check
```

Start with the installer and read the script before running it:

```bash
bash scripts/install.sh
# or: pnpm run install:autodev
```

Both entrypoints invoke the canonical `autodev install` command and forward installer options unchanged. Normal installation reconciles an existing ChatGPT tunnel; enable the optional tunnel explicitly on first setup with `pnpm run install:autodev --enable-chatgpt-tunnel`. Run the read-only installation diagnostic with `pnpm run install:autodev --check` (equivalent to `bash scripts/install.sh --check`), without tunnel mutation flags.

`scripts/install.sh` passes `--env-file-if-exists="$repo_root/.env"` to Node.js so
a git-ignored `.env` file at the repository root is loaded automatically when
present (including during MCP gateway/tunnel provisioning). Explicit
environment variables set in the calling shell take precedence over `.env`
values, and `scripts/install.sh` continues normally when no `.env` file exists.
Never commit `.env` (already ignored via `.gitignore`), log its credentials, or
expose `.env` files through external MCP tools.

The Commands MCP serves the command catalogue installed in the Runtime home it
runs from: `$AUTODEV_HOME/config/commands.json` for provider sessions and
`$CODEX_HOME/config/commands.json` for the ChatGPT gateway, which leaves
Commands out until one is installed. Every install copies the checkout's
`config/commands.json` into both homes when the installation is activated,
beside the gateway reconcile and service restart, with no separate approval
step; an agent-run `install:autodev` does the same through its post-settle
activation. An invalid catalogue fails the install. Until the next install, a
live edit to the checkout's catalogue changes nothing, and
`bash scripts/install.sh --check` reports the installed copy as drifted.

The Commands backend supports native MCP tasks for commands that outlive a
request, provided the client and gateway negotiate and route the task lifecycle.
Its lifecycle is kept in the Runtime home's private run directory,
under `run/command-tasks/<role>-<workspace>/`, one owner-only record per task:
a task that was still running when its backend ended is reconciled as **failed**
with the reason, never as completed, and its command is never replayed, while a
task that had already finished keeps its result so a reconnecting client can
still collect it. Records are visible only to the session that created them and
are dropped once their retention window passes. A task id is a handle, not a
credential: a session that presents another session's task id is refused.

If the backend pool observes an unfinished HTTP response disconnecting, it
cancels only that response's pending RPC using the translated backend request
ID. A native task already acknowledged by the backend remains retained;
unconfirmed task creation retains its existing uncertainty boundary. This
does not prove that every tunnel or client timeout propagates disconnects
through Supergateway, so long Commands still require native task lifecycle
acceptance. Do not retry a command whose outcome is unknown or discard its
workspace lease.

Check the installed combined endpoint's native task listing separately from
gateway readiness and tool discovery:

```bash
pnpm autodev -- gateway check-tasks
```

The operator-only check authenticates to the configured local external role
surfaces, opens a fresh MCP session, and performs only `tasks/list` when it is
advertised. It prints role, negotiated protocol and a bounded status (no task
handles, results or credentials). An empty set of surfaces or any non-OK status
exits nonzero. A `method-not-found` result is expected with the confirmed
Supergateway 4.5.0 combined-task routing limitation; `not-advertised`,
`listing-failed` and `initialize-failed` distinguish other failures.
`unexpected-tasks` indicates an isolation concern, and `listing-incomplete`
is not a pass. This is a loopback listing check only, not full lifecycle or
tunnel acceptance. See [Commands migration](commands-mcp-migration.md#13-open-decisions-and-known-blockers).

Verifying the Commands surface after an install uses the existing Control API
reads, not a separate dashboard: `get-mcp-catalog` carries the Commands
backend's declaration, `get-mcp-applied` the applied projection and
`get-mcp-runtime` what the Runtime observed.

Two failures are worth recognising in the gateway's log. `Commands MCP
unavailable -- no installed command catalogue in <home>` means the backend has
no installed copy in that Runtime home and refused to start; run the installer.
`The installed command catalogue resolves inside the authorized workspace`
means the copy was found inside the workspace being served, which would let a
live edit change the running grant; the backend refuses to start and runs only
from the installed Runtime. A command that cannot reach the network is expected to fail:
dependency installation goes through the backend's own loopback registry proxy,
and every other command runs with the network denied.

Gateway tool discovery is reconciled against the installed immutable Runtime generation, the selected workspace, the canonical role and permission policy, and the approved Commands catalogue. A new generation or workspace invalidates the reviewed inventory; unchanged inputs reuse the reviewed cache. Explicit operator tool selections persist independently of temporary backend availability and are intersected with current reviewed tools on automatic reconciliation. An empty selection restores the role's reviewed default. If the connected app advertises a tool but a call returns `Unknown tool`, compare fresh gateway and tunnel `tools/list` results and the backend's actual listing and call behavior after a managed install; do not add duplicate tools or broaden grants to work around stale discovery.

`.rulesync/permissions.jsonc` declares portable CLI read, command, and tool permissions. Its `autodev-filesystem.localReadOnlyDirectories` also declares which existing provider directories the local filesystem MCP can read outside the workspace. The installer bundles that declaration with the Runtime generation. The filesystem MCP grants whole directories, so the list names specific skill, prompt, plan, and knowledge directories. Local MCP writes remain limited to the admitted workspace. The external ChatGPT gateway keeps its workspace and skill directory scope. Role contracts still govern which tools a session can use.

A role whose canonical contract includes XACPX requires the complete, actually discovered delegation lifecycle, including the seven peer tools. Installation runs gateway reconciliation from the materialized Runtime release so that discovery, its vendor launcher, and its isolated orchestration IPC use the same release. An incomplete review is not reusable even with an unchanged policy digest. The isolated discovery coordinator must successfully call `peer_list` and receive an empty request list. An incomplete inventory reports the missing tool names; an advertised peer surface whose RPC check fails reports the readiness failure separately. Either failure stops reconciliation before publishing or restarting the gateway, retaining the existing generation. Installed readiness additionally verifies the normally admitted local XACPX route, its required inventory, and empty task and peer listings after Router maintenance. This does not override explicit narrowing of the external combined surface. Investigate the failing declaration, isolated RPC check or admitted route before rerunning the managed installer; do not add synthetic tools, change permissions, or delete the review cache to force success. Discovery alone does not establish live delegation readiness.

XACPX's native `mcp-stdio` client no longer uses shared `run/xacpx/config.json` or `state.json` files. The launcher generates a private per-process projection of the admitted workspace and canonical child roles, and allocates a fresh vendor-state path; existing files from earlier installations are not read or modified. This removes concurrent configuration overwrite and stale vendor-state conflicts without resetting Router-owned tasks. Reinstallation and a tool refresh are required to exercise the corrected live launcher.

The installed Runtime resolves its dependencies from a protected closure that
the installer deploys with `pnpm deploy --prod` into
`$CODEX_HOME/.deps-<hash>/node_modules`; it no longer links the checkout's
`node_modules`. A dependency, patch or `core`/`data` change in the checkout is
therefore live only after the next install.

Provider-specific `ensure-*` and `run-*` scripts are intentionally separate so a machine can enable only the providers it has credentials for. Use environment variables documented in each script to override local binary paths and project roots; do not add machine secrets or generated logs to this repository.

### Qualifying an installation

`pnpm autodev qualify` checks whether the installed system works, not only
whether its files match. It never installs, restarts or changes anything. Pass
`--area <name>` to check one part; the last run is kept, and Overview in the
Console shows it.

The `gateway` area includes one safe call to each local code tool: Filesystem,
Commands, the language server, the code graph and semantic search. Each goes
through a role's own gateway surface into the first enabled workspace that has
a checkout, grants a delegated role the tool and is admitted by the gateway. The
answer has to show that the tool can do its work, such as a graph that holds
files. The report names the role, workspace, time taken, what was shown and the
workspaces left out, never the answer. It also gives the version the server
declares and a short fingerprint of the tool's schema, which changes when the
tool's inputs or outputs do. It calls no outside documentation server
and starts no provider turn.

The `config` area follows every skill a role is given to the file that role is
told to read. It fails when the file is missing or belongs to another skill, and
says nothing about whether an agent used it.

One call per tool says nothing about the other roles and workspaces. Add
`--workspace <owner/repo>`, `--role <name>` or both to call each tool as every
role that has it in the scopes you name, or `--every-scope` for all of them.
Each scope is its own check, with the time of a first call, a second one and
the slowest of four made together. The
gateway starts a server process for each, so expect a full run to be slow and
use memory. Control-C stops a run; the next one carries on from there.

| Verdict       | Meaning                                                 |
| ------------- | ------------------------------------------------------- |
| `passed`      | It was seen working.                                    |
| `failed`      | It answered with a failure, or its surface is missing.  |
| `blocked`     | It is not ready, or something it depends on is missing. |
| `untested`    | Nothing was observed, such as when no checkout exists.  |
| `unsupported` | This host has no supported way to provide it.           |

### Module compile cache

AutoDev runs from TypeScript sources with Node.js type stripping, so every
process that starts has to compile the whole module graph before it can do
any work. The command line alone compiles several hundred modules, and the
AutoDev MCP server compiles the operation tree the same way.

Both entrypoints therefore enable Node.js' module compile cache before they
load their command tree, and load the command tree with a dynamic import so
that the cache is in place before those modules are compiled. The compiled
form of an unchanged file is the same every time, so the second start of a
process skips the work the first one did.

The cache lives in Node.js' own directory under the operating system's
temporary directory, unless `NODE_COMPILE_CACHE` names another one. It is a
cache: a directory that cannot be written or read costs one compilation and
never correctness, so a process that cannot use the cache still runs.

A test run gets a cache of its own. The test harness names one directory for
the whole run -- the runner starts every test file as its own process, and
they all descend from the same runner -- and every process those tests start
inherits it, so the modules a run compiles are compiled once. Each process
marks itself in the cache while it runs, and the last one to leave takes the
cache with it, so a run still leaves the operating system's temporary
directory as it found it.

### Router ingress retirement and generation cutover

Automatic Router ensure is non-destructive: a failed or unavailable health probe does not establish that the serving ingress is idle. The direct ensure path requests a non-replacing launchd start, refuses cold startup beside an occupied or unobservable listener, and preserves live or unobservable tracked fallback processes (including a newly started launcher whose readiness has not been verified) and their PID evidence instead of signalling them. A preserved fallback reports a distinct readiness/ownership failure with its log diagnostic; only observed exit or verified stale attribution with a free listener permits cold replacement. Healthy readiness for a tracked or freshly launched fallback requires the same sole-listener PID proof as launchd and a stable recognized fallback process identity across the probe. If another service fails to reload, the direct ensure hooks are scoped to the failed bridge labels rather than reinvoking the already-reloaded Router; missing launchctl retains the explicit cold bridge ensure path. Coordinated whole-ingress maintenance still requires the explicit verified admission/drain transaction; do not force restart merely because the health probe failed.

An install also replaces the OpenCLI browser service (`com.codex.opencli-proxy`), but only after the service confirms it has no browser turn running. A busy service is left to finish. Under launchd it compares the release it runs with the installed one every 10 seconds, and once they differ and it is idle it exits so that launchd starts the installed release. A service that gives no usable answer after three requests cannot be assumed to do that, so the install names it, prints the restart command and exits with a failure.

The installed-source launcher starts the ingress from an immutable Router release. The ingress authenticates management requests against the installer's private `control-token` file. Run `scripts/install.sh --materialize-only --rotate-ingress-secret` to rotate the token while the ingress continues serving. The new credential takes effect for subsequent control requests and survives an ingress restart. If rotation is refused by an ingress running an older release, bring up the updated ingress before retrying. The ingress claims the management socket before opening shared-state or XACPX sockets. After a forced exit, the next ingress can reclaim the abandoned sockets. Managed workers negotiate a shared-state wire contract during startup, before applying state or announcing readiness. Stable ingress contract 17 and shared-state contract 10 support both worker managed-turn admission and standalone specialized Codex allocation. Ingress contract 11 introduced affinity routing for the gateway-internal XACPX workspace retirement RPC, which releases the old coordinator claim only after an exact positive close acknowledgement. Standalone role launchers connect to the operator's private ingress through an allocation-only connection, get the canonical model/effort and reserve capacity before launch, and release after settlement. The isolated analyst uses the operator's source Codex home for admission, never its isolated provider home; no Router connection credentials are forwarded to the model. A normal install checks both canonical sockets and both contract versions, and compares the verified serving ingress's executable source closure (including admission policy) and protected dependency closure identity against the new publication. A change to supervisor code or dependencies, or an older/incompatible owned ingress, requires whole-ingress maintenance and requalification. Worker-only releases with identical ingress code/dependencies retain the running supervisor. Installation replaces the ingress only through the [verified hand-over](#replacing-the-router-during-an-install), and preserves any loaded Router whose zero-downtime activation cannot complete, including when control is unavailable; it also refuses to reap an unmanaged or unobservable Router listener. A cold bootstrap requires an unloaded job and observed free Router port and cannot issue a destructive restart on a bootstrap race. The install names the reason it could not replace the ingress, says the release is not in service yet, and never recommends stopping a Router whose work is unverified. It does not restart dependent services or fall back to direct ensure. Coordinate whole-ingress replacement only after active work has settled, then rerun the installation; a failed activation is not proof of idle. Unverifiable releases fail closed, and a newer contract is never implicitly downgraded; if a worker encounters an unversioned or insufficient shared-state owner it fails closed with an explicit compatibility error rather than failing later during delegation. Installed end-to-end cutover acceptance remains pending. For the ingress entrypoint, `AUTODEV_ROUTER_INGRESS_DRAIN_MS` defaults to `30000` (30 seconds) and starts when a ready successor takes over. A worker generation's asynchronous activity count is advisory. Normal retirement requires a private generation- and nonce-bound admission-close proof from the actual quiescent worker and an independent atomic check and fence at the canonical shared reservation owner. A busy predecessor retains its exact affinity; a short conditional probe declines fresh old-affinity requests before forwarding with HTTP 503 `router_generation_retirement_pending` or XACPX `ORCHESTRATION_UNAVAILABLE` instructing retry with the same coordinator. If shared state cannot confirm after the worker tentatively closes, an acknowledged nonce-bound release reopens that worker. At expiry of the ordinary drain period, active or unverified generations (including a worker without the protocol) remain held up to their bounded execution ceiling. Once verified, an otherwise drained generation proceeds to graceful worker shutdown. Existing terminal watches retain their admissions, and positive-to-zero activity grants an ordinary drain grace within the ceiling. Forced expiry or observed worker exit terminates remaining requests and affinity on only the retiring generation; this reports unverified quiescence, retains uncertain durable receipts, and never retries or migrates a forwarded operation. This worker-generation protocol does not itself certify whole-ingress maintenance across external execution owners. The XACPX worker returns `ORCHESTRATION_COORDINATOR_BUSY` while a delegated turn, follow-up, or cancellation cleanup is active. An acknowledged close releases session affinity after the work settles. A XACPX task watch reports `cancel_requested` while cancellation is pending. The task stays active until the turn and cleanup settle, and failed cleanup appears as a failed task. Outstanding XACPX RPCs still count toward the retiring worker's in-flight requests, including when the calling socket disconnects. If a forwarded RPC loses its reply, the ingress reports `ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN` and never replays it. If a worker crashes or hits the forced execution ceiling first, subsequent requests for its pinned sessions fail closed. Claims recorded by the installed ingress also survive a full ingress restart. The private SQLite file under `$CODEX_HOME/run/router-session-affinity` stores digests of session identities. Requests for a lost ACP session receive `410 router_session_generation_lost`. A header that only names the caller's own session, such as Codex's `session-id`, pins nothing: the worker keeps no state for it, so the caller continues on the next worker or ingress. XACPX registration can rebind the same coordinator and physical workspace only with durable proof of no prior mutations or a verified checkpoint from `$CODEX_HOME/run/xacpx-coordinators` and a compatible successor. Completed task, group and peer records survive; unapproved peer requests are cancelled when their original transport is gone. The worker writes a dirty checkpoint before execution, clears it only after all admitted operations and known executor cleanup settle, and never replays interrupted work. A dirty checkpoint is restored for owner-scoped inspection with unfinished tasks marked failed; further mutations remain blocked by `ORCHESTRATION_RECOVERY_REQUIRED` until every durable executor receipt establishes settlement or a trusted operator independently verifies prior settlement and records an exact checkpoint-bound attestation. The authenticated live owner or an exclusive offline journal lease is required; malformed/unreadable evidence and live uncertainty remain fail-closed; see [XACPX subagent delegation](xacpx-subagent-delegation.md). A pre-journal claim without proof remains `ORCHESTRATION_SESSION_GENERATION_LOST`; recovery cannot reconstruct historical tasks that were never persisted. A rollback worker without journal support cannot receive a journaled coordinator. Stateful MCP returns [HTTP `404` for a terminated session](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management). All live worker releases, pending crash recovery and the rollback target remain protected from generation GC. `AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS` defaults to `60000` (60 seconds) and starts when the supervisor sends `SIGTERM`. The supervisor sends `SIGKILL` if the worker still has not exited at the end of this grace. Both settings must be positive integer milliseconds within the native Node timer limit (2,147,483,647). Keep the worker shutdown grace longer than the worker's own `CODEX_ROUTER_SHUTDOWN_DRAIN_MS` plus cleanup time. The authenticated Unix-socket retirement endpoint reports HTTP `202` until both traffic retirement and process exit have been observed, then `200`; the ingress status's `retired` state describes traffic retirement alone. `pnpm autodev -- router rollback` reactivates the retained prior release through the same authenticated control socket and readiness gate as a forward activation, under a new generation ID named after the restored release, and prints the activation result; it refuses when the control secret is not installed, the ingress does not answer, or no prior generation is retained. `pnpm autodev -- router ensure` starts the Router through launchd (or the tracked fallback launcher) exactly as provider launches do. An ingress restart resumes the last committed worker release and retains its rollback target. The installer reconciles the current publication through authenticated activation after bootstrap. See the [migration tracker](autodev-console-migration.md#zero-downtime-router-generation-deployment--pending) for outstanding cutover requirements.

#### Replacing the Router during an install

A release that changes the ingress itself goes live only by replacing it, and
the running ingress allows that only when nothing it owns would be lost.

1. **Before anything is built or published**, the installer asks the running
   ingress what it owns. Work that never ends by itself, or an ingress that
   serves but does not say what it owns, refuses the install there, with nothing changed. Work that is still running is announced.
2. **At the hand-over**, the installer waits up to 10 minutes for running work,
   with the Router still admitting new work. It then closes admission and waits
   up to 30 seconds for the rest. A refusal reopens admission.
3. Workers that finished their task and are only kept for a follow-up are closed
   as the last step, once nothing else holds the hand-over. A later follow-up to
   such a worker starts a new session.

These do not hold a replacement up, because the next ingress reads the same
records from disk and keeps the same hold:

- a coordinator whose executions all ended and whose unsettled receipts are
  final failures. It still needs `autodev xacpx reconcile`;
- a turn reservation whose owner is gone or has given up on it. It keeps its
  provider slot until its own evidence settles it, or until you
  [settle it](#freeing-a-stuck-turn).

A refusal names each `xacpx_coordinator`. `autodev xacpx list` gives its
workspace, and `autodev xacpx inspect <coordinator> <workspace>` the evidence
it needs.

#### Freeing a stuck turn

When a turn's supervisor could not prove that everything it started has ended,
the turn keeps its provider slot. The Console lists it under execution turn
recovery with its reservation ID. To free it:

1. Run `autodev xacpx inspect-turn <reservation-id>`. It shows the worker and
   coordinator, the workspace, the supervisor's process identity, the failed
   cleanup receipt, and every reason why the turn cannot be settled yet.
2. Check that nothing the turn started is still running, including detached and
   remote processes. A supervisor that is gone does not show that.
3. Run the `settle-turn` command that the inspection prints, with a short note of
   what you checked.

Settling frees that one slot, keeps your note with the inspected evidence, and
replays nothing. It is refused while the supervisor runs, when no supervisor or
failed cleanup receipt identifies what the turn started, and when anything
changed since the inspection; inspect again then. Repeating a settlement whose
answer you did not see is safe. Agents are not offered either command, except a client you gave the host-admin capability.

#### Replacing the services that run commands

The Runtime Commands service and the MCP gateway each own a command scheduler,
and stopping either one cancels the commands it runs. The installer drains each
of them first: no new command starts, and running ones finish within their own
deadlines. A command refused meanwhile says that nothing ran. A service that
offers no drain is replaced once no command runs below it, for which the
installer waits up to 10 minutes. If the commands do not settle, or cannot be
observed, that service keeps running and the installation fails there.

An installation unloads or disables only the launchd jobs of its own home. A job
loaded from another home's launch agent is left running and the install stops
with an error, also when that file is gone but the job still runs.

A Router worker uses its assigned generation-private XACPX socket for its own
orchestration calls, even when it inherits the `XACPX_ORCHESTRATION_SOCKET`
override for the stable public endpoint. Other processes keep using the public
endpoint, which routes coordinator requests by session affinity during
generation retirement.

### Typed CLI commands

`pnpm autodev -- --help` lists every command family and the values each one
accepts. The list is generated from the same declarations the dispatchers
validate against, so a command cannot be advertised there and rejected by the
CLI:

```text
Usage: pnpm autodev -- <command> [subcommand] [options]

Commands:
  check
  operations
  config show|init|set|validate|import
  workspaces discover|scripts
  render contract|mcp
  router run|ensure|rollback
  repo bootstrap
  qualify
  install
  lease list|release
  gateway check-tasks|check-tools|check-xacpx|goal-tabs
  xacpx list|inspect|reconcile|inspect-live|reconcile-live|inspect-offline|reconcile-offline|inspect-turn|settle-turn
```

Render target arguments (after `render`; bracketed options are optional):

```text
    contract --output <file>
      [--subagents-dir <dir>] [--root-config <file>] [--contract <file>] [--check]
    mcp --mcp-source <toml> --output <file>
      [--check]
```

The checkout-relative defaults are `.rulesync/subagents` for `--subagents-dir`,
`.rulesync/mcp.jsonc` for `--root-config`, and `config/execution-contract.json`
for `--contract`.
`--mcp-source` must point to a Codex TOML MCP projection; `.rulesync/mcp.jsonc`
is its source, not a directly accepted input. Output paths and catalog inputs
remain required where shown. For example, generate the projection and render to
a temporary working directory without changing tracked configuration:

```sh
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
pnpm exec rulesync generate --input-roots .rulesync --targets codexcli --features mcp --output-roots "$tmpdir" --silent
pnpm autodev -- render mcp --mcp-source "$tmpdir/.codex/config.toml" --output "$tmpdir/mcp.toml"
```

Every rejection names the values it would have accepted, so a typo does not
require reading the source to recover. Omitting a subcommand says which one is
missing rather than reporting the command itself as unknown:

```console
$ pnpm autodev -- workspaces disover
autodev: unsupported workspaces subcommand: disover (expected one of: discover or scripts)
```

Commands exit `0` on success and `2` on a rejected argument. Diagnostics go to
stderr through `writeErrorLine`; command output goes to stdout, so a caller can
separate them.

### Repo-specific git and tool exclusions bootstrap

`scripts/bootstrap-repo-exclusions.sh` (also available via `autodev repo bootstrap`
and `~/.local/bin/autodev-bootstrap`) idempotently reconciles a checkout's
`.git/info/exclude` and tool-specific exclusions without manually configuring each
repository. It adheres to the configure-once-globally principle: universal local
and tool-generated artifacts are ignored at the user/global level
(`~/.gitignore_global` and `~/.config/repomix/repomix.config.json`), so arbitrary
repositories work out-of-the-box without modifying tracked repository files.

When entering a codebase, the bootstrap runs automatically on session start
(via the `SessionStart` hook) or can be executed directly:

```bash
autodev repo bootstrap            # reconcile active repository
autodev repo bootstrap --check    # report only, exit 1 if changes are pending
# or: bash scripts/bootstrap-repo-exclusions.sh [--check] [<repo-root>]
```

It inspects the active repository and toolchain configuration:

- **Global Git excludes verification:** Detects whether the operator's global
  excludes file (`git config core.excludesFile`, falling back to
  `$XDG_CONFIG_HOME/git/ignore` or `~/.gitignore_global`) is effective and
  covers universal tool artifacts.
- **Active Repomix mode:** Repomix respects `.gitignore` and global excludes
  by default (`useGitignore: true`). If a repository's local `repomix.config.json`
  explicitly disables gitignore (`"useGitignore": false`), the bootstrap safely
  creates/merges `.repomixignore` with the required Repomix, CocoIndex, LSP, and tool
  cache patterns and ensures it is kept untracked in `.git/info/exclude`.
- **Repository-specific needs:** Leaves the exclusion of Rulesync's own outputs
  to `rulesync gitignore`, which writes them to `.git/info/exclude` instead of
  the tracked `.gitignore`. The bootstrap does not write a second copy of that
  rule: Antigravity does not load skills from a gitignored `.agents/skills/`,
  so the exclusion has to live in the exclude file, and `rulesync gitignore`
  owns it there.
- **Machine-local fallbacks:** Adds universal tool fallbacks (`.claude/settings.local.json`,
  `repomix-output.*`, `.repomix/`, `.repomixignore`, `.cocoindex_code/`, `.lsp/`,
  `.agent-cache/`, `.playwright-mcp/`, `mcp_debug.log`) only when no global
  excludes file is effective yet.
- **Idempotence & preservation:** It never modifies tracked `.gitignore` or
  tracked repository files, preserves pre-existing user configuration, and reruns
  are byte-identical when nothing has changed.

`tests/bootstrap-repository-exclusions.test.ts` exercises the script against real
temporary git repositories to prove idempotence, Repomix mode adaptations,
safe merging, no-duplication guarantees, and non-zero exit outside a git repository.

### Code graph

The `code-graph` MCP server answers structural questions (transitive callers
and callees, file imports and importers) from a persistent graph of the
workspace built by the pinned `@lzehrung/codegraph-core` library. There is no
separate install step, database or bootstrap: the library and its prebuilt
native parser come with the Runtime's pnpm dependencies, and the graph is built
on the first query or `graph_status` call and refreshed from the working tree
on later queries. The gateway runs the engine in one child process for all
roles and stops it after ten minutes without a call, which returns its memory;
the next call reloads the graph from its cache; a standalone client starts `runtime/src/mcp/code-graph-main.ts` through
`run-autodev-mcp.sh code-graph`.

The index lives in `<AutoDev state>/code-graph/<sha256 of the workspace path>/`
(by default `~/.autodev/code-graph/`), never in the repository. One process
holds a workspace's cache at a time; a second one is told to use the shared
gateway. Deleting a cache directory only costs a rebuild. `bash scripts/install.sh --check`
reports `ok code graph native parser backend` when the platform's prebuilt
parser loads. Ownership, limits and measurements are in
[codebase-context-target.md](codebase-context-target.md#code-graph--structural-repository-understanding).

The checks resolve the tools the way the MCP launcher resolves them, because
the launcher is what has to run them: AutoDev's own installs under
`$AUTODEV_HOME/tools/` or an explicit operator override, never a copy that
happens to be on `PATH`.

Native MCP clients such as Claude Code also start servers with a minimal
environment, which may omit Node even when it is installed through pnpm. The
launcher checks `PATH`, then `PNPM_HOME/bin/node` (or pnpm's platform-default
bin directory); `AUTODEV_NODE_BIN` can select a Node executable explicitly.
Without Node, all three AutoDev MCP processes exit before their server starts,
and the client reports the generic `Connection closed` transport error.

### User configuration composition

Codex user-level configuration is managed via a composed model rather than a direct symlink:

- **Portable runtime/provider source (`config/config.autodev.toml`):** Contains AutoDev-owned model/provider, telemetry, feature, and shell/runtime settings that are not canonical RuleSync agent-facing configuration. Agent/skill/MCP/hook/permission definitions belong in RuleSync where supported; `.rulesync/mcp.jsonc` is canonical for MCP declarations and `.rulesync/permissions.jsonc` is canonical for Codex and Antigravity permissions and command rules (`default_permissions = ":danger-full-access"`, `approval_policy`, `approvals_reviewer`, `tools.web_search`, and `$CODEX_HOME/rules/rulesync.rules`).
- **Composer (`runtime/src/config/compose-user-config.ts`):** Deterministically merges the portable source, the Rulesync-generated Codex MCP projection, and the Rulesync-generated Codex permissions projection (`codexcli`) with existing machine-local state at `$CODEX_HOME/config.toml`. AutoDev-owned settings win conflicts, while operator-specific keys (such as `notify`, `projects`, `marketplaces`, desktop/TUI preferences, custom non-AutoDev MCP servers, and user-added skills) are preserved. Legacy `[permissions.*]`, `sandbox_mode`, and `[sandbox_workspace_write]` keys from older installations are stripped so stale sandboxes cannot linger.
- **Root role settings:** The root turn is the orchestrator, so the composer applies the `autodev.mcp` grants of `.rulesync/subagents/orchestrator.md` to each server the MCP projection declares: a granted server is enabled with its `tools` allowlist (`enabled_tools`) and `approval` (`default_tools_approval_mode`); a server the orchestrator is not granted is disabled. Launch keys stay with the projection. This is what gives native and Claude-served root turns the orchestrator's scoped CodeGraphContext tools rather than CGC's full surface.
- **Hook and state handling:** `.rulesync/hooks.jsonc` is the sole hook declaration source, and it declares one shared block with no per-target override. The installer generates provider projections alongside repository skills. Codex hooks are written only to `$CODEX_HOME/hooks.json` (a regular file rendered by Rulesync's user-level projection): Codex loads that file and the working project's `.codex/hooks.json`, so a repository copy ran every hook twice in AutoDev sessions; the installer removes it and trusts only the user-level path. `--check` validates those outputs, including that the repository carries no `.codex/hooks.json`. The composer removes legacy Codex hook event arrays while preserving `hooks.state` and unrelated machine-local state. Codex runs a hook only when `[hooks.state]` in `$CODEX_HOME/config.toml` holds the hash it computes for that hook's definition, and it skips a hook whose stored hash is missing or stale without saying so; the installer therefore computes those hashes from the hooks file it just wrote (`runtime/src/platform/hook-trust.ts`), the way Codex computes them, instead of keeping a table of them, so a declaration change cannot leave a hook untrusted. Rulesync projections are lossy where documented: Codex cannot retain `prevent_idle_sleep`; Copilot projects `PreToolUse` but not `SessionStart`; Antigravity projects `SessionStart` and `PreToolUse` but not `SubagentStart` or `UserPromptSubmitted`. Validate the actual provider projection and hook behavior against the current Rulesync sources.
- **Orchestration policy lives in the skill, not in a hook:** The root's delegation policy is carried by the always-enabled `orchestration` skill, which Rulesync projects to every target, and enforced by the `role-sandbox` `PreToolUse` hook, which refuses the git-history subcommands for a root model (and by the same list as Copilot's `--deny-tool` arguments). No hook injects policy into a prompt: the injection the root-delegation hook used to perform was removed, and the hook itself is gone. The body of `.rulesync/subagents/orchestrator.md` names the orchestration layer as the root's delegation surface; it is the only orchestrator prompt, and the runtime installs it read-only.
- **Regular file output:** Writes an atomic regular file to `$CODEX_HOME/config.toml` (never a symlink). Codex resolves configuration at startup, and symlinking would cause local overrides to be overwritten or lost.
- **Legacy seed retirement:** `config/config.toml` is no longer tracked or authoritative. An older installation with a valid symlink target is migrated once into a regular composed file at `$CODEX_HOME/config.toml`; a broken legacy symlink fails closed rather than discarding machine-local state.
- **Drift detection:** `bash scripts/install.sh --check` invokes the composer in `--check` mode to detect any drift between the installed configuration and the composed portable source without writing changes.

Each AutoDev role is one RuleSync subagent file, `.rulesync/subagents/<role>.md`.
Its body is the role's complete, static system prompt and holds only what is
specific to that role. Its frontmatter carries RuleSync's own `name`,
`description` and `targets: []` (roles run only through XACPX, so RuleSync never
projects them into a provider's native subagent directory) plus an `autodev`
section: `kind`, `readOnly`, `shell`, `hooks`, `reasoning.summary`,
`webResearch`, `skills`, `skillsPolicy`, and `mcp`, whose keys are the granted
servers, each with an optional `tools` allowlist, `approval` mode and `envVars`
allowlist. `data/src/rulesync/subagent-parser.ts` is the single parser, and
nothing is rendered into `$CODEX_HOME/agents/`; the installer removes role files
an older installation left there. Provider identity remains configured in the
provider profiles/catalogs, while role names stay stable and codebase-agnostic.
Roles do not pin a reasoning effort; the Router's allocation supplies it, which
keeps MiniMax-M3 (`none` or `high`) and MiniMax-M3.1-Flash (`low`
through `max`) compatible. A role names servers by their `.rulesync/mcp.jsonc`
names, and the root orchestrator may only be granted servers that file declares.

Instructions every AutoDev agent shares (repository instructions, safety,
reporting, codebase navigation and the delegated-role rules) are not repeated in
any role. They live once in `.rulesync/global/rules/agent-baseline.md`, a separate RuleSync
input root that only the installer's user-level (`--global`) render reads, so the
repository's project-level projection never carries a second copy. That render
writes each provider's user instruction surface: `$CODEX_HOME/AGENTS.md`,
`~/.claude/rules/agent-baseline.md`, `~/.gemini/config/rules/agent-baseline.md`,
`~/.copilot/instructions/agent-baseline.instructions.md`, and the managed MiniMax
Code profile's `AGENTS.md`. These are regular files; an older symlink at
`$CODEX_HOME/AGENTS.md` is replaced. Claude ACP children load user settings
(`settingSources: ["user"]`) so the rule reaches them. Copilot children
load custom instructions, so the rule reaches them (together with the
workspace's own instruction files); Antigravity children load `~/.gemini/config/rules/` even with
`--include-default-customizations=false` and an isolated `--app-data-dir`
(verified live on agy 1.5.25). `opencli` web-chat roles have no instruction file,
so they do not yet receive the baseline.

`.rulesync/mcp.jsonc` declares the `code-graph`, `lsp`, `cocoindex-code`,
and `playwright` MCP servers through the installed `run-autodev-mcp.sh` launcher,
`openaiDeveloperDocs`, `exa`, `context7`, and `googleDeveloperKnowledge` by URL.
`exa` (`https://mcp.exa.ai/mcp`) provides web search and page fetching for the
`docs-researcher` and `smart` roles in place of provider-native web search and
web fetch tools, which are disabled across all providers (`webfetch: deny`,
`codexcli.tools.web_search = false`, role `web_search = false`, Copilot
`--excluded-tools`, and ACP `session/request_permission`).
`context7` is the hosted
`https://mcp.context7.com/mcp` server that resolves third-party library IDs and
returns version-pinned docs and source snippets; the operator supplies the
`CONTEXT7_API_KEY` secret — in macOS Keychain (service `CONTEXT7_API_KEY`, via
`node runtime/src/platform/install-state.ts keychain set CONTEXT7_API_KEY` or
Keychain Access), or exported as
an explicit environment override — and AutoDev injects it only into role
processes that enable `context7`, where Codex's `bearer_token_env_var` plumbing
forwards it as the bearer token. The
`context7` entry is registered at user-level but the role subagents explicitly
gate it: `docs-researcher` and `explorer` enable it (their bounded work
frequently needs to answer "how do I call method X on library Y" or "what's the
current signature for API Z"); `orchestrator` and `browser-tester` explicitly
disable it so the root turn never picks it up and the UI-testing role never
diverts from Playwright. Other roles (`default`, `worker`, `validator`,
`smart`) intentionally omit `context7` and follow their existing MCP surface.
`googleDeveloperKnowledge` is Google's official Developer Knowledge MCP at
`https://developerknowledge.googleapis.com/mcp`, whose `search_documents`,
`get_documents`, and `answer_query` tools serve Google's own documentation
corpus. Its credential is a Google API key sent in the `X-Goog-Api-Key` header,
and the declaration names the variable rather than the key:
`"headers": { "X-Goog-Api-Key": "${GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY}" }`.
A `${VAR}` header value is AutoDev's convention for "this header's value comes
from the environment variable VAR" (the same convention RuleSync uses);
RuleSync gives the Codex projection Codex's native `env_http_headers` spelling
for it, Codex reads the variable from its own process environment, and every
AutoDev-owned surface (the bridge MCP catalogue, the Control API's declared and
applied MCP state) keeps the `${VAR}` reference, so no tracked file and no
catalogue holds the key. The operator supplies
`GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY` the same way as `CONTEXT7_API_KEY` — in
macOS Keychain (`install-state keychain set GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY`),
in the environment AutoDev runs in, or in `$CODEX_HOME/.env`. The role subagents
gate it the way they gate `context7`: `docs-researcher` and `smart` enable it,
`orchestrator` explicitly disables it so documentation research is delegated
rather than done by the root turn, and every other role omits it. Without a key
the server still starts and answers authentication failures, so its tools are
simply unusable. The launcher resolves binaries from
AutoDev's pinned devDependencies while preserving the active workspace as the
MCP process cwd, so a target repository does not need to duplicate those
packages.

That cwd contract only holds when the caller launches from inside the
workspace. A host that starts MCP servers from its own process directory
instead leaves `cocoindex-code` with no project at all: `ccc mcp` binds its
index to the nearest ancestor holding `.cocoindex_code/settings.yml` and
refuses to start when there is none, and its auto-init cannot create one on a
read-only root. The settings file is the project marker, not the directory:
`~/.cocoindex_code/` is ccc's user-level directory (`global_settings.yml` and
its daemon), so it never makes the home directory a project.
Such a caller sets `AUTODEV_MCP_WORKSPACE` to the absolute path of the active
workspace, and `runtime/src/mcp/launcher.ts` runs the server there rather than
inheriting the caller's directory. The launcher rejects a relative or missing
workspace rather than starting in the wrong project, and initializes a
cocoindex project only when no ancestor already holds one. It initializes where
`ccc init` itself would: the nearest ancestor below the home directory that
holds `.git`, otherwise the workspace. It refuses to initialize the home
directory, any of its ancestors or the filesystem root, because that would index
everything beneath it, so a server started with no workspace (for example from
`$HOME`) exits with that reason instead.
`AUTODEV_MCP_WORKSPACE` composes with `AUTODEV_REPO_ROOT`, which selects the
AutoDev checkout supplying the launcher code and its pinned binaries, so a host
with more than one AutoDev checkout still runs the workspace it intends.
`tests/config/mcp-launcher.test.ts` covers both.

The launcher also resolves the tools it starts — `ccc`, from the hash-locked
environment under `$AUTODEV_HOME/tools/cocoindex-code/` — and it resolves them
from the home the server runs with. A host that runs its provider CLI under a
temporary `HOME` (the Antigravity bridge does, to isolate the CLI's own
configuration) hands the servers it starts a home that holds none of the user's
tools, and the launcher then reports an installed tool as missing ("AutoDev
CocoIndex Code environment is missing"). `ccc` also reads its global settings from that home, so
the same home decides whether the server can serve at all.

Backend execution must resolve the installed binary and permitted configuration from trusted Runtime context, independently of a provider's isolated HOME. The launcher checks each candidate before selecting it; a nonexistent home-local binary must not shadow a working installation. The gateway target centralizes this backend environment selection and restricts access to approved workspace/index roots and required runtime dependencies. Do not solve missing tools by granting arbitrary home-directory access.

Both resolve from pinned AutoDev devDependencies (`lsp-mcp-server` and `@playwright/mcp`) rather
than `pnpm dlx @playwright/mcp@latest`; `dlx @latest` re-resolves the package on
every cold start (network + startup latency), grows the pnpm `dlx` cache, and
drifts the version across hosts and agents, so it is not used. Code-oriented
roles (`default`, `explorer`, `worker`, `validator`, and `smart`) enable the
`lsp` server and the `lsp-mcp-server` skill. The normal implementation roles
(`default` and `worker`) scope `lsp` with `enabled_tools` to its precision
tools: symbol lookup (`lsp_find_symbol`, `lsp_smart_search`), definitions,
references, implementations, type hierarchy, hover, signatures, document
symbols, diagnostics, and rename/code-action/format refactoring. They do not
see `lsp_workspace_symbols` (CocoIndex owns discovery and `lsp_find_symbol`
bundles it), `lsp_call_hierarchy`, `lsp_file_imports`, or `lsp_related_files`
(`code-graph` owns call and dependency relationships), or the editor and
server-lifecycle tools. `explorer`, `validator`, `smart`, and `orchestrator`
keep the full LSP surface as the fallback for questions the preferred owner
cannot answer. `tests/config/config-rendering.test.ts` freezes that split. The LSP MCP starts language servers lazily per detected project root. `lsp_server_status` reports every configured language server — `available` before it starts, `running` once it started, and the configured servers whose command is not installed under `unavailable_servers` — so it answers which language servers are usable without a semantic call. An empty `servers` array now means no language server is configured at all, which is a broken setup. Verify with a file-scoped semantic operation followed by status; do not prewarm every language server during installation.
The canonical Rulesync configuration contains provider-specific current projection overrides. The ACP profile and gateway target must deliver the exact effective role tools, regardless of the provider's user-level registry. The `browser-tester` and `smart`
roles use the pinned TypeScript language server from the Runtime's
dependencies, and Python files use the pinned Pyright language server
(`pyright` 1.1.414, `pyright-langserver --stdio`), also a Runtime dependency:
neither needs a Python interpreter or pipx to run. Pyright discovers a
workspace's interpreter and its installed packages from the `python` on the
server's `PATH` or the project's own `pyrightconfig.json`/`[tool.pyright]`
settings (`venvPath`/`venv`), and falls back to its bundled typeshed stubs.
The launcher puts the Runtime's `node_modules/.bin` and Node ahead of `PATH`
and starts the LSP MCP server in the Runtime directory
`runtime/src/mcp/lsp-mcp/`, whose `lsp-mcp.json` selects Pyright for Python.
lsp-mcp-server reads its configuration from its working directory first, so a
workspace's own `.lsp-mcp.json` never chooses the commands it spawns.
Language servers for other languages are registered in AutoDev's own
`$AUTODEV_HOME/config/consumer.json` under `lsp.servers` (`id`, `extensions`,
`languageIds`, `command`, `args`, optional `rootPatterns`). The consumer schema
validates them: `command` is a bare name resolved on the server's `PATH` or an
absolute path, never a relative one; ids are unique; and `typescript` and
`python` belong to AutoDev and cannot be replaced. With any registered, the
launcher writes the Runtime configuration plus those servers to a private
temporary directory (mode 0600, writable even in read-only confined launches),
starts the server there and removes it when the server exits; an invalid
`consumer.json` fails the launch. The upstream user-level
`~/.config/lsp-mcp/config.json` is not read. Pyright offers no document formatting or folding ranges; `lsp_format_document` and
`lsp_folding_ranges` report `CAPABILITY_NOT_SUPPORTED` for Python. The `browser-tester` and `smart`
role subagents grant the `playwright` server with tool approval `approve`. The
`browser-tester` and `docs-researcher` roles are not granted `lsp` because their
bounded work does not require code navigation. AutoDev declares the MCP bridge, browser
automation, and TypeScript language-server dependencies so this repository can
launch and use them with `pnpm exec`. Other active repositories need to expose
the same `lsp-mcp-server` and `playwright-mcp` commands through their package
manager for the user-level MCP entries to work there. The `docs-researcher`
role enables the OpenAI Developer Docs, Context7, and Google Developer
Knowledge MCPs and Codex's native `web_search` tool, which includes web
fetching/opening and is the appropriate search/open/read path for authoritative
websites. Do not add a separate Codex `web_fetch` tool. Their rendered remote
MCP entries set `transport = "streamable_http"`, which the installed Codex
0.153.x role loader requires even when `url` is present.
Playwright is reserved for explicitly granted UI/browser testing roles; documentation-only and ungranted root roles do not receive it. Resolve tool names and grants from the current role contract, rather than relying on a provider's native tool surface. All ACP profiles and the shared Supergateway (including authenticated ChatGPT sessions) enforce the same canonical role and workspace policy, without provider-specific read-only restrictions.

CocoIndex Code is a Runtime-owned, hash-locked Python project:
`runtime/src/shared/cocoindex-code/pyproject.toml` pins
`cocoindex-code[full]==0.2.44` and its `uv.lock` records the SHA-256 of every
package in the closure. On Linux, `torch` comes from PyTorch's CPU index, since
the index embeds with small local models and the PyPI Linux wheels pull several
GB of CUDA libraries. Every install runs the pinned uv's `uv sync --frozen
--no-build` into `$AUTODEV_HOME/tools/cocoindex-code/<uv.lock digest>/` on a
uv-managed CPython 3.13 under `$AUTODEV_HOME/tools/python`, with its package
cache in `$AUTODEV_HOME/cache/uv` and user uv configuration ignored. Nothing is
compiled, and no host Python, pipx or Homebrew is used. A repeat install is a
no-op check (about 2 s); missing packages are restored, and when `ccc` still
does not report the pinned release every package is reinstalled from the lock.
An environment of an earlier lock is removed once the new one verifies. A `ccc`
on `PATH` (an earlier pipx install, for one) is never adopted; it can be
removed with `pipx uninstall cocoindex-code`. `--check` reports a missing
environment or another version (`ccc version`). An `AUTODEV_COCOINDEX_BIN`
override is operator-owned: it must run, and it is never installed over.
Upgrading CocoIndex Code means changing the pin, running `uv lock` in that
directory and committing both files. Alpine/musl hosts are not supported for
CocoIndex Code because `torch` publishes no musl wheels; set
`AUTODEV_SKIP_COCOINDEX_INSTALL=1` there. The `code-graph` server needs no install step (see "Code graph"): its
first query builds the graph, and an answer that reports `indexing` means the
build is still running, not that the code is absent. CocoIndex Code stores its
incremental semantic index in the workspace's `.cocoindex_code/` directory and
is used when the relevant concept or implementation location is unknown. Its MCP search refreshes changed files; `ccc init`
is needed only if the MCP reports that the repository is not initialized.

`pnpm clean` deliberately prunes `.cocoindex_code/` from both artifact
cleanup walks. Unlike a build cache, this directory holds live daemon-owned
incremental state as well as project settings. Deleting it while the daemon
is running can leave semantic search unusable even with refresh enabled
(see [CocoIndex issue #210](https://github.com/cocoindex-io/cocoindex-code/issues/210)).
For an already broken index, the operator should first run `ccc doctor` in
the affected checkout. If the target index is missing or stale and ordinary
indexing fails, use the upstream supported recovery: `ccc reset -f` followed
by `ccc index` in that checkout. This resets generated index data, not source
code; do not use `reset --all`, remove the settings, or reset other projects.
Agents continue using the authorized MCP interface; these are operator
maintenance commands, not new agent shell permissions.

The `code-graph` allowlist, in every code-capable role subagent and (through
the orchestrator role) the root config, is its five read-only tools:
`graph_status`, `find_symbols`, `find_callers`, `find_callees`, and
`file_dependencies`. The server has no indexing, deletion or query-language
tool to withhold. The installer runs
none of `codex mcp add`, `copilot mcp add`, or `agy mcp add`: Rulesync writes
user-level MCP files from the canonical declaration. The code-intelligence
tools need no host Python, pipx or Homebrew: the language servers are Runtime
dependencies and CocoIndex Code runs in its uv-provisioned environment.
`AUTODEV_SKIP_COCOINDEX_INSTALL=1` skips CocoIndex Code.

**uv.** Astral's `uv` provisions AutoDev's hash-locked Python environments
(CocoIndex Code and the Playtesting statistics worker) and the CPython they run
on. The installer installs it like the GitHub MCP server: `UV_RELEASE` in
`runtime/src/shared/executables.ts` pins 0.14.0 and the SHA-256 Astral
publishes for each platform archive (the static musl builds on Linux), the
archive is downloaded with Node's `fetch` over HTTPS only, verified, and
published to `$AUTODEV_HOME/tools/uv/<version>/uv`. A `uv` on `PATH` is never
adopted; `AUTODEV_UV_BIN` selects an operator-owned executable. The statistics
worker runs `uv run --frozen` against `runtime/src/playtesting/statistics/` in
its own environment, `$AUTODEV_HOME/tools/playtest-statistics/<lock
digest>/`, next to the managed CPython it is built on, so a worker of
another `AUTODEV_HOME` never rebuilds the environment a running worker uses.

Code-capable roles receive the contracted `code-graph`, CocoIndex and LSP tools; other roles must not receive ungranted code-navigation tools. The current ACP provider profile implementation (`runtime/src/acp/provider-profiles.ts`) isolates native settings and effective role capabilities. Missing required tool exposure is an integration defect, not a reason to weaken a role or exclude a provider on tool support. At gateway cutover every provider connects only to its role-scoped gateway endpoints.

The installer exposes the shared canonical skills through `$HOME/.agents/skills/` and `$HOME/.claude/skills/`; root orchestrators receive the orchestration skill, and leaf roles receive only their own contracted skills. XACPX manages delegation; no parent-native spawn path or provider-specific tool mirroring is required.

Headless subagents run noninteractively and cannot answer interactive permission
prompts. The installer projects static Antigravity CLI permissions from
`.rulesync/permissions.jsonc` (via `rulesync`) into
`~/.gemini/antigravity-cli/settings.json` and layers dynamic, machine-local
workspace `read_file` grants on top; for AutoDev-managed turns the ACP profile must apply the selected role's effective grants without widening user or operator denies. Read-only roles keep the Antigravity sandbox and never
receive `--dangerously-skip-permissions` or `command(*)`. If a native command is
not allowed, the leaf prompt directs the model to stop retrying it and return a
visible summary that records the limitation.

- Web research permissions: `read_url` (`webfetch: { "*": "allow" }` in
  `.rulesync/permissions.jsonc`) for headless document and URL inspection.
- Scoped literal read grants for shared configuration: `read_file(~/.agents)`,
  `read_file(~/.codex)`, and `read_file(~/.gemini)` (in agy, directory grants provide recursive access without globs).
- Scoped `read_file(<root>)` grants for every configured workspace.
- A small fixed `unsandboxed(...)` allowlist (`pwd`, `pnpm test`, and the
  repository Python test command) declared in `.rulesync/permissions.jsonc`; this is not a general shell grant.

By default, the installer grants read access to the current AutoDev repository root.
When working across multiple repositories or projects, configure the roots via the
colon-separated `AUTODEV_AGY_READ_ROOTS` environment variable:

```bash
export AUTODEV_AGY_READ_ROOTS="/path/to/repo1:/path/to/repo2"
bash scripts/install.sh
```

The installer normalizes each entry, strips empty segments, and deduplicates
paths. Per-root grants stay narrow (`read_file(<root>)`) instead of graduating to
`command(*)` or global `--dangerously-skip-permissions`, because the headless
surface for read-only roles is bounded code-search navigation rather than shell
execution. These installer grants support direct CLI use. AutoDev-managed
read-only turns build an isolated settings copy from the validated request
workspace, preserve explicit denies, and do not inherit user command, write, or
`unsandboxed(...)` grants. User-configured `read_url(...)` rules remain separate
from local file access. Read-only roles must retain enforceable sandbox restrictions; write-capable roles retain their authorized policy. Broad shell
execution is never granted to read-only validation roles.

Run the installer with `--check` to validate that all configured workspace roots
and required MCP/read grants are present in the settings file:

```bash
bash scripts/install.sh --check
```

If any configured workspace or required MCP permission is missing, `--check`
reports the missing grants and exits with a non-zero status.

The installer links every skill whose frontmatter declares `targets` (plus any
curated skill enabled by a role subagent) into `$HOME/.agents/skills/` and `$HOME/.claude/skills/`; today that is:

- `architecture-documentation`
- `autodev-router-mcp`
- `ccc`
- `code-simplification`
- `diagnosing-bugs`
- `doubt-driven-development`
- `game-playtesting`
- `impeccable`
- `improve-codebase-architecture`
- `lsp-mcp-server`
- `orchestration`
- `playtest-analysis`
- `remove-legacy-shims`
- `resolve-merge-conflicts`
- `retrieving-developer-knowledge`
- `source-driven-development`
- `writing-agent-skills`

The shared engineering skills are repository-agnostic and intended to apply
across local Codex development. `code-simplification` focuses on DRY, KISS,
cohesion, coupling, ownership, fragmentation, and abstraction cleanup.
`diagnosing-bugs` focuses on reproducible failure signals, root-cause tracing,
falsifiable hypotheses, evidence-safe instrumentation, regression guards, and
verification against the original symptom. `improve-codebase-architecture`
focuses on ownership, module depth, seams, dependency direction, locality, test
surfaces, and structural change amplification. `resolve-merge-conflicts`
provides an intent-preserving conflict-resolution workflow plus a bundled
compact context extractor so agents can inspect unresolved paths and hunks
without loading whole conflicted files by default. `doubt-driven-development`
applies adversarial verification before a meaningful change hardens, including
ownership, coupling, and assumption checks. `writing-agent-skills` guides the
design, revision, and validation of new `SKILL.md` content.

Each role subagent in `.rulesync/subagents/` lists the skills it is granted in
`autodev.skills`. The execution contract
(`config/execution-contract.json`) projects that mapping for runtime
consumers. A skill that a repository keeps in its own `.agents/skills` needs no
listing: every role working in that repository may use it, unless a role list
names it. Managed agents launch without their client's own skills, so the role
prompt lists the skills the role holds in that workspace and the file to read
for each. Per-role enablement is intentionally narrow so a role does not
inherit capabilities it does not need:

- `default` (general-purpose developer) enables `code-simplification`,
  `diagnosing-bugs`, `impeccable`, `improve-codebase-architecture`,
  `remove-legacy-shims`, and `resolve-merge-conflicts`.
- `worker` (bounded implementation) enables the cross-workspace
  implementation set: `code-simplification`, `diagnosing-bugs`,
  `doubt-driven-development`, `impeccable`, `improve-codebase-architecture`,
  `remove-legacy-shims`, and `resolve-merge-conflicts`.
- `smart` (full-capability, broad work) enables the same cross-workspace
  set as `worker`, plus `retrieving-developer-knowledge`.
- `validator` (read-only verification) enables `diagnosing-bugs`,
  `doubt-driven-development`, and `impeccable` so it can reason about bugs,
  frontend craft, and adversarial verification without making changes.
- `orchestrator` keeps `orchestration` plus the navigation pair
  (`ccc`, `lsp-mcp-server`) and explicitly disables it on every leaf role so
  children do not inherit parent delegation policy.
- `explorer` keeps `ccc` and `lsp-mcp-server` for read-only codebase
  navigation.
- `docs-researcher` enables `source-driven-development` and
  `retrieving-developer-knowledge` for authoritative documentation research.
- `playtester` enables `game-playtesting`, and `playtest-analyst` enables
  `playtest-analysis`.
- `browser-tester` deliberately enables no engineering skills; its bounded
  work is Playwright UI testing.

### Model-API providers (Lattice)

Lattice is a _model-API provider_: an OpenAI-compatible chat API
(`https://chat.lewd.win/v1`) with no agent CLI of its own. Its turns run in a
host agent CLI the operator chooses on the provider's Console page (**Agent
CLI**); MiniMax Code is currently the only registered host and the default.
See [provider routing](provider-routing.md#model-api-providers-lattice) for the
category, host choice and Control API route.

- **Route and models:** `config/providers.jsonc` owns the endpoint, the
  credential environment variable (`LATTICE_API_KEY`) and the `modelApi`
  declaration (protocol and default per-model budget). Runtime discovers models
  from the account's model listing. `config/catalogs/lattice-model-catalog.json`
  may enrich display names, reasoning and per-model budgets without choosing
  models. Lattice exposes no reasoning-effort control, so its entries list no
  effort level and an assignment that names one is refused. Embedding-only models cannot serve chat-agent turns.
- **Credential:** create a key in Lattice's Account -> API keys and give
  AutoDev the secret in macOS Keychain (service `LATTICE_API_KEY`, via `node
runtime/src/platform/install-state.ts keychain set LATTICE_API_KEY` reading
  from stdin), or export `LATTICE_API_KEY` in `$CODEX_HOME/.env`. An explicit
  environment variable overrides Keychain. The key is never written into a
  tracked file or into any MiniMax Code configuration.
- **Host profile:** the installer materializes
  `$AUTODEV_HOME/providers/mcode-model-api`, an AutoDev-owned MiniMax Code
  profile that registers every model-API provider as a custom provider whose
  key is the `${LATTICE_API_KEY}` reference MiniMax Code resolves from the
  environment the Runtime hands it (that key only). It needs no MiniMax
  sign-in, and its main agent carries only the tools a small model API accepts.
  `install --check` reports it as `MiniMax Code model-API profile`. Successful
  model discovery registers the account's current chat models there before
  enabling allocation; keys MiniMax Code itself writes into that `config.yaml`
  are kept. The operator's own `~/.minimax` profile is not enrolled with Lattice:
  a standalone `mcode` that should reach Lattice needs its own custom provider.
- **Enabling:** Lattice follows the same runtime eligibility and operator
  preference rules as other providers. Its discovered models appear in the
  Console's Providers view; the operator can set preferences or disable it there.

### Skill-surface lockdown

AutoDev's portable source (`config/config.autodev.toml`) suppresses Codex
plugin families that are noise for this repository, so the root
orchestrator turn's model context lists only `openai-docs`, the AutoDev
skills under `.rulesync/skills/`, and the existing
`ccc`/`lsp-mcp-server`/`orchestration` triple. Codex 0.154.0 distinguishes
two skill-discovery surfaces, and the suppression uses the smallest knob
that works for each:

- **Whole-plugin disable** (`[plugins."<plugin>@<marketplace>"] enabled = false`)
  is the only mechanism Codex 0.154.0 honours for plugin-provided
  skills: `[[skills.config]] name = "<plugin-skill>" enabled = false`
  does **not** gate them. With the plugin disabled, the marketplace
  vanishes from the rendered request's `### Skill roots` and the plugin's
  skills disappear from `### Available skills`. Captured against the live
  plugin cache from an isolated CODEX_HOME pointed at the real
  `~/.codex/plugins/cache`. Every skill-declaring plugin AutoDev does not
  use is disabled: the whole `openai-primary-runtime` family (`pdf`,
  `documents`, `presentations`, `spreadsheets`, `template-creator`),
  `sites`, `openai-developers`, `openai-templates`, and `cloud-environment`
  from `openai-curated-remote`, and `sites`, `browser`, `computer-use`,
  and `visualize` from `openai-bundled`. `sites`
  ships from two marketplaces that declare the same
  `sites-building`/`sites-hosting` skill names, so both copies must be
  disabled. `plugin-management` is deliberately left enabled as the
  operator's escape hatch for re-enabling any of the above. `codex-app-tools`
  is explicitly enabled because AutoDev narrows its `codex_app` MCP to
  `request_user_input`. Plugins that declare no skills (for example `github`)
  are not named here at all and stay under the operator's local config.
- **Bundled-plugin tool lockdown** covers the whole `openai-bundled`
  marketplace, including the plugins that declare no skills. `unified-computer-use`
  is the one that ships tools rather than skills: its `cua_repl` MCP server
  is Codex's native computer-control surface, and its tools reach the model
  directly. It is disabled in the portable source with the rest of the
  family, and the composer disables any other bundled plugin the portable
  source does not enable - including the plugins Codex has installed under
  `$CODEX_HOME/plugins/cache/openai-bundled/`, which Codex enables when no
  config names them.
- **Per-skill disable** (`[[skills.config]] name = "<skill>" enabled = false`)
  works for the four Codex `.system/` skills that are not relevant to
  AutoDev: `imagegen`, `plugin-creator`, `skill-creator`,
  `skill-installer`. `openai-docs` is intentionally kept because Codex
  self-knowledge is directly relevant to this repository.
- **Remote-installed plugin skills** need per-skill disables too. Codex
  Desktop 0.167 lists the skills of plugins installed for the account
  (`openai-curated-remote`) even when the portable source disables the
  plugin: every agent on 2026-11-12 carried `openai-developers`, `sites`,
  `visualize`, `google-drive`, and `work-pets` skills, about 6 KB of
  context per thread, and `cloud-environment` (`cloud-desktop`,
  `cloud-environment-runtime`) also surfaced from the plugin cache. The
  account's `openai-templates` skills, which the
  machine-local config disables by name, were absent. So the portable
  source also disables each of those skills by `<plugin>:<skill>` name,
  and `google-drive`, `work-pets`, and `cloud-environment` as plugins. An isolated `CODEX_HOME`
  cannot reproduce this, because it has no account-installed plugins. Check
  the next live rollout's `### Available skills` to confirm.
- `[skills.bundled] enabled = false` is **not** used at user level
  because it would also suppress `openai-docs`. The `browser-tester` role
  (`autodev.skillsPolicy.bundledEnabled: false`) keeps that key because that role legitimately does not need
  `openai-docs`; it is a valid key in 0.154.0 and removes the bundled
  `.system/` skills for that role.

The whole-plugin disables are written under the portable source so
`compose-user-config.ts` re-asserts them on every install, even when Codex
Desktop regenerates the user's local config. The composer treats
AutoDev-owned `[plugins]` keys as authoritative against the operator's
existing entries, so editing `~/.codex/config.toml` by hand does not
survive: the next install re-asserts `enabled = false`. To use a
suppressed plugin again, flip it in `config/config.autodev.toml` (or drop
its entry entirely, which returns ownership of that plugin to the
operator's local config) and re-run the installer. Only plugins the
portable source does not name are left to machine-local state, with one
exception: the `openai-bundled` marketplace is off by default, so a bundled
plugin the portable source does not enable stays disabled even when the
local config turns it on, and a bundled plugin Codex installs after the last
install is named - disabled - by the next one. Enabling one of those means
enabling it in `config/config.autodev.toml` and re-running the installer.

`autodev-request-capture` and `autodev-session-diagnostics` are **AutoDev-specific, repository-only** development skills because they operate on its runtime, transports, and session evidence. `opentelemetry` is also currently projected at repository level, but its engineering guidance is project-independent; the active project's documentation owns concrete observability decisions. `writing-agent-skills` is reusable and declares user-level targets. Repository-only skills omit `targets` and reach the repository skill folders; `orchestration`, `ccc`, and `lsp-mcp-server` target Copilot in addition to their user-level installation because Copilot's cloud agent has no user-level skills. External curated skills declared in `rulesync.jsonc` (`sources`) are
materialized under `.rulesync/skills/.curated/` via `rulesync install --frozen`
and projected alongside the repository skills. Curated skills granted by a role
are also linked at user level by the existing installer. Two transports carry them: `vercel-labs/agent-skills`,
`multica-ai/andrej-karpathy-skills`, `google/skills`, and `pbakaus/impeccable` come from GitHub and are pinned in
`rulesync.lock` (`react-best-practices`, `karpathy-guidelines`, `retrieving-developer-knowledge`, and `impeccable`), while the
skills that the packages this repository already depends on ship -- `acpx`
from `acpx`, `quota-axi` from `quota-axi`, `opencli-autofix`,
`opencli-browser`, and `opencli-usage` from `@jackwener/opencli`, and
`getting-started` and `table-state` from `@tanstack/react-table` -- are
fetched from the npm registry and pinned in `rulesync-npm.lock.json`. The
manifest names the package and no version, the way the GitHub sources name a
repository and no ref: the lockfile records the release the frozen install
fetches, and that release is the version the workspace installs, so a skill
always documents the CLI this repository runs.

For `impeccable` specifically, AutoDev integrates only the curated skill and its
reference playbooks without installing upstream hooks, subagents, or the engine
binary:

- **Launcher:** AutoDev does not preinstall the engine binary or grant extra
  shell, cache-write, or network permissions. The upstream launcher can download
  and execute a checksum-verified binary when those capabilities are available;
  skill enablement is not approval to do so. Use `SKILL.md`'s direct-read fallback
  when execution is not authorized, reading existing `PRODUCT.md` and `DESIGN.md`
  and the applicable reference playbooks through permitted tools.
- **Hooks and subagents:** Upstream design-detector hooks (`$impeccable hooks
on`) and upstream agent manifests (`agents/*.toml`; RuleSync also strips
  `agents/openai.yaml` from source-installed skills) are not wired. AutoDev
  retains `.rulesync/hooks.jsonc` and XACPX role subagents as the sole hook and
  delegation authorities.
- **Telemetry:** AutoDev does not execute the launcher during skill installation,
  install upstream hooks, or add dedicated Impeccable instrumentation. This is
  not an upstream telemetry opt-out: an independently authorized engine run may
  contact Impeccable's catalog and update services. Before such a run, use its
  documented `DO_NOT_TRACK=1` or project `telemetry: false` opt-out and respect
  the existing network policy. Ordinary skill usage is observed through AutoDev's
  standard session telemetry.

Keep the canonical registered user-level skill content in AutoDev; update the
skill directories there and rerun the installer when changing this setup. The
installer links each complete skill directory with an absolute target; do not
link an individual `SKILL.md` file because Codex currently skips file-level
symlinks. Its `--check` mode rejects missing or relative skill-directory links
and symlinked `SKILL.md` files. Restart Codex or start a new task after
installation so user-level skill discovery refreshes.

### Prompt catalog (commands for every provider)

`.rulesync/commands/*.md` is the single tracked source for AutoDev's custom
prompts (slash commands) in every provider Rulesync supports. The file name is the prompt name; agents
surface them as `/<name>`. Each file declares `targets: ["*"]` and a concise
`description:` in YAML frontmatter, followed by the prompt body. The catalog is
the union of the prior AutoDev Codex prompt catalog and the AutoDev-owned
generic scheduler catalog formerly published at `.agents/prompts/*.md`:
the eight pre-existing entries (build-fix, css-cleanup, file-organize,
merge-prs, new-feature, optimize, resolve-merges, test-fix) keep their
AutoDev Codex-specific bodies, the fifty-one directly-migrated entries keep
the original `.agents/prompts/<slug>.md` body verbatim, and the three slugs
that appeared under both names (bug-fix, lint-fix, dedupe-helper / former
helper-substitution) were merged in place so the AutoDev rulesync body
remains the only entry for each. The current catalog is:

- `bug-fix` — pick the next major/outstanding issue and fix it at the source.
- `build-fix` — fix outstanding build issues, failures, or errors.
- `css-cleanup` — comprehensive CSS DRY / dedupe pass.
- `dedupe-helper` — refactor code to use a shared helper or platform API.
- `file-organize` — pick two organization issues and reorganize around them.
- `lint-fix` — fix outstanding lint errors and warnings properly.
- `merge-prs` — review open PRs against master, merge or re-implement worthwhile ones, and resolve local merge conflicts strategically.
- `new-feature` — pick and implement a high-value scoped feature.
- `optimize` — profile, measure, and fix performance bottlenecks.
- `resolve-merges` — resolve local merge conflicts safely.
- `test-fix` — investigate failing tests and fix root issues.

The installer projects the catalog through Rulesync's `codexcli` commands
feature into `$CODEX_HOME/prompts/<name>.md` (one regular file per catalog
entry, mode `0o644`). Rulesync's `codexcli` commands feature is global-only
and honors `$HOME` rather than `$CODEX_HOME`, so the installer runs Rulesync
with `$HOME` pointed at a throwaway `mkdtempSync` directory and copies each
generated prompt into the real `$CODEX_HOME/prompts/` via
`materializeRuntimeFile`. Data's `RuleSyncRepository` validates and reads the
canonical `.rulesync/commands/` catalog. Runtime's `loadCodexCommands` selects
entries targeted at `codexcli` or `*`; both the installer and `checkCommands`
use this same inventory. The materializer fails loudly if a selected command
produces no projection or if Rulesync generates a prompt without a canonical
Codex target. The `$CODEX_HOME/prompts/` directory is AutoDev-owned and
reconciled — any `*.md` not in the selected catalog is removed during install
via `removeStalePaths`, so unmanaged prompts cannot drift in.

The Console's Prompt detail renders the canonical Markdown body with raw
HTML disabled. Its read-only Git history lists the newest 20 committed versions;
selecting one displays its source and a unified diff against the current working
tree. These views use the `list-prompt-versions` operation and do not check out or
modify Git state. A non-Git repository reports history as
unavailable rather than as an empty version list.

The Codex desktop app reads `$CODEX_HOME/prompts/` only when its window
opens (the Electron main process sends `custom-prompts-updated` from its
renderer-ready handler and never watches the directory). A running app keeps
expanding `/prompts:<name>` to the text it loaded at launch, however many
installs have happened since. The installer therefore prints
`updated Codex prompts: <names> -- restart the Codex app ...` whenever an
install added, rewrote, or removed a prompt; restart (quit and reopen) the
Codex app to pick them up.

`rulesync.jsonc` gives `commands` to the targets that own a command surface, so
every `rulesync generate` from that config (the installer's repository
generation, its `--check`, and Copilot's cloud setup steps) projects the
catalog into each project target's native command surface, as Rulesync defines
it:

- Claude Code: `.claude/commands/<name>.md` (`/<name>`).
- GitHub Copilot: `.github/skills/<name>/SKILL.md` (`/<name>`).
- Antigravity (CLI and IDE): `.agents/skills/<name>/SKILL.md`, invoked as
  `/<name>`. Antigravity retired workflows (`.agents/workflows/`) on
  2026-10-19 in favour of skills, which are invoked the same way, so Rulesync
  projects commands as skills. The IDE reads the same project
  `.agents/skills/` directory, so the `antigravity-cli` target covers both.
  Codex also reads `.agents/skills/`, so it lists these as repository skills
  in this repository.

These outputs are untracked (`.gitignore` lists the first two;
`.agents/skills/` is in `.git/info/exclude`). Rulesync skips project-mode
commands for `codexcli` (global-only) and `agentsmd` (simulated only), which is
why the installer projects Codex prompts separately as above. Edit canonical prompt
sources in the repository, then run the standard installer and read-only verification.
The [target Console](autodev-console-target-state.md#read-only-rulesync-configuration-views) inspects these sources and projections without writing them; older installed editors are pre-cutover behavior.

Upstream Codex marks custom prompts deprecated in favour of skills while
they remain functional, so the catalog stays as prompts (not skills) and
surfaces through `/<name>` invocations today. Re-running the installer is
idempotent: `tests/rulesync-commands.test.ts` covers the catalog shape, the
projection contract, the materialization, and the reconciliation; the typed
install-check verifies the live `$CODEX_HOME/prompts/` matches a fresh
projection. After editing `.rulesync/commands/*.md`, run:

```bash
node --test tests/rulesync-commands.test.ts
bash scripts/install.sh --check
```

### Seed-retirement acceptance

An upgrade is accepted when the installer/composer creates a regular, non-symlink
`$CODEX_HOME/config.toml` from the portable source and Rulesync MCP projection,
reads an existing legacy symlink target only during migration, and preserves
machine-local values such as projects, notifications, custom MCP
servers, and trusted hook state. Re-running the installer must be idempotent;
`bash scripts/install.sh --check` must pass afterward.

Destructive Git commands and unsafe shell commands are blocked by Codex's native rules engine (`permission.bash` in `.rulesync/permissions.jsonc`). The installer projects those rules via Rulesync and copies them to `$CODEX_HOME/rules/rulesync.rules` as a regular file: Codex loads a rules entry only when it resolves to a file directly inside `$CODEX_HOME/rules/` and skips symlinks silently, which leaves every rule inert. `bash scripts/install.sh --check` reports a missing, symlinked, or stale `rulesync.rules` file as drift. Validate projected rules without running a command using `codex execpolicy check --pretty --rules "$CODEX_HOME/rules/rulesync.rules" -- git reset --hard HEAD`.

The rules deny direct `ccc` CLI execution from agent shell commands (code-capable roles must use the configured `cocoindex-code` MCP server; `run-autodev-mcp.sh cocoindex-code` still launches its backend process), prompt on `git commit --amend`, and deny destructive Git history/worktree operations (`git checkout`, `git reset`, `git stash`, `git clean`, `git rebase`, `git restore .`, `git branch -D`, force pushes), superuser/raw-disk commands, and catastrophic recursive deletion targets (`rm -rf /`, `~`, `.`, `..`, `.git`).

### Codex command rules: only entries inside the rules directory load

Codex reads command rules from `$CODEX_HOME/rules/*.rules`. It loads an entry only when that entry resolves to a file **directly inside `$CODEX_HOME/rules/`**. A symlink whose target sits anywhere else — the repository checkout, another file in `$CODEX_HOME`, or a subdirectory of `rules/` — resolves outside that directory and is skipped **silently**: no error, no warning, and no rule from the file takes effect.

That is why the installer copies the projected `rulesync.rules` into `$CODEX_HOME/rules/rulesync.rules` as a regular file (`0o644`) instead of symlinking it.

**Detection.** Look at the installed file directly or run `--check`:

```bash
ls -l "$CODEX_HOME/rules/rulesync.rules"   # a regular file, not a symlink
bash scripts/install.sh --check              # reports "rule file rulesync.rules" drift
```

`install.sh --check` compares the installed file against a fresh projection of `.rulesync/permissions.jsonc` by content and rejects a symlink, so a drifted installation is visible without running Codex at all.

**Verified how.** The behaviour was reproduced against real Codex binaries (an isolated `CODEX_HOME` holding one rule file, a throwaway workdir, and a scripted fake provider):

```bash
node .rulesync/skills/autodev-session-diagnostics/scripts/rule-loading-probe.ts --codex "$(command -v codex)"
```

`tests/config/command-rules.test.ts` pins both the `codex execpolicy check` decisions on projected `rulesync.rules` and the regular-file copy behavior (replacing any symlink).

### Codex command rules: the exemption is granted per command, not per session

The `allow` rules in `agents/rules/default.rules` are what let an agent stage
and commit. Codex's `workspace-write` sandbox keeps `<root>/.git` read-only, so
an allowed command runs outside the sandbox and an unallowed one cannot write
the index at all — it fails with `.git/index.lock: Operation not permitted`.

That exemption is decided **per command**, and Codex judges a chain as a
whole: the chain runs outside the sandbox only when **every** part of it
matches a rule. So the shape of the command decides whether the agent can
commit:

| Command form                                   | Can write `.git` |
| ---------------------------------------------- | ---------------- |
| `git add <path>`                               | yes              |
| `git add -- <paths>` (many paths, one command) | yes              |
| `git add <path> && git status --short`         | yes              |
| `git add <path>; git status --short`           | yes              |
| `git add <path> && git commit -m "…"`          | yes              |
| `cd <dir> && git add <path>`                   | no               |
| `git add <path> 2>&1`                          | no               |
| `git add <path> \| cat`                        | no               |
| `for f in <paths>; do git add "$f"; done`      | no               |
| any of the above with `shell: "/bin/bash"`     | no               |

The last row is a separate mechanism: Codex resolves the `shell` argument by
**name** through `PATH`, ignoring the directory in the path you give it. On an
Apple Silicon machine `bash` is often a Homebrew x86_64 build that runs
translated, and macOS keeps the sandbox on a translated shell, so the
exemption never applies. The default shell works.

The read-only inspection commands (`git status`, `git diff`, `git rev-parse`,
`git ls-files`, `git branch`) are allowed so that the natural
`git add … && git status` chain works. `git log` and `git show` are not: the
root orchestrator's own policy refuses to read Git history at all.

**Do not probe the write access with `touch .git/<file>`.** It matches no
rule, so it is sandboxed by design and always fails, including in a session
that stages successfully — a session that read that failure as ".git is
read-only" had never tried a real `git add`. On this machine the tell for a
sandboxed command is the noise the login shell makes when it is sandboxed
(`/Users/<user>/.rvm/scripts/rvm: line 15: /bin/ps: Operation not permitted`);
its absence means the command ran outside the sandbox.

**Verified how.** The same harness as the rule-loading probe: a real Codex
against a throwaway Git repository and an isolated `CODEX_HOME` holding the
tracked rules file, with a scripted fake provider (no API key, no network).
The probe stages one file through each command form and reports which forms
keep the write access:

```bash
node .rulesync/skills/autodev-session-diagnostics/scripts/git-write-access-probe.ts --codex "$(command -v codex)"
```

Observed on 2026-11-21 with `codex-cli 0.171.0-alpha.13` (the Codex app
bundle): the table above, with the `&& git status` chain failing before the
read-only inspection rules were added and passing after.

### How `.git` becomes writable: three mechanisms, measured

The exemption above is one of three ways an agent can write `.git`, and they
are not interchangeable. Measured on 2026-11-21 with `codex-cli 0.171.0-alpha.13`
(the probe drives a real Codex against a throwaway repository; `--writable-root`,
`--permission-profile` and `--no-sandbox-mode` select the configuration):

| Mechanism                                                              | Who can write `.git`                    | `git add … && git status`                    | `git config core.hooksPath` |
| ---------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------- | --------------------------- |
| the sandbox alone (`workspace-write`)                                  | nobody                                  | no                                           | no                          |
| an execpolicy `allow` rule                                             | that one command, outside the sandbox   | yes, when every part of the chain is allowed | no                          |
| `[sandbox_workspace_write] writable_roots = ["<repo>/.git"]`           | every command                           | yes                                          | **yes**                     |
| `writable_roots = ["<repo>/.git/index"]` (a file)                      | nobody — a writable root is a directory | no                                           | no                          |
| a Codex permission profile, `".git/**" = "write"`                      | every command                           | yes                                          | **yes**                     |
| a permission profile, `".git/**" = "write"` + `".git/config" = "read"` | every command except `.git/config`      | yes                                          | no                          |

Two facts follow from the table:

- **A writable root is a directory, and a permission profile is not.** The
  sandbox's `writable_roots` cannot say "writable `.git/index`, not
  `.git/config`": a file path as a writable root has no effect, so the smallest
  grant that works is the whole `.git` directory, and that lets any command
  plant a hook. A Codex permission profile (`default_permissions` plus
  `[permissions.<name>.filesystem]`) is path-scoped _with specificity_: the more
  specific `".git/config" = "read"` wins over the broader `".git/**" = "write"`,
  so staging works while `.git/config` stays read-only.
- **A selected permission profile overrides the sandbox.** With
  `default_permissions` set, the profile's filesystem table decides what is
  writable — `sandbox_mode` and `[sandbox_workspace_write]` no longer do. That
  is also why AutoDev does not let Rulesync generate the Codex permission
  profile: one global profile flattens the per-role tiers
  (`config/config.autodev.toml` + `config/execution-contract.json`), which is
  the 2026-11-11 incident recorded above.

The execpolicy `allow` rule stays the mechanism AutoDev uses: it is per
command, so every other command keeps `.git` read-only, and it does not
disturb the sandbox the roles run in.

## Safety

- Inspect launch-agent plists before loading them with `launchctl`. The model
  router plist keeps `KeepAlive` and `RunAtLoad`, separates stdout/stderr
  under `$CODEX_HOME/run/`, uses `ProcessType=Interactive` (launchd throttles
  the CPU and disk I/O of every other type, `Standard` included), and sets an
  `ExitTimeOut` large enough for the router's drain timeout before launchd
  SIGKILLs it. Inspect the other provider plists independently; they may have
  different lifecycle and log-path contracts.
- Commands and agents that AutoDev starts run at a lower CPU priority than its
  services (`nice` 10), so a test suite that fills every core does not stall
  the router or gateway. On an idle machine they run at full speed.
- Every service LaunchAgent sets `AUTODEV_NODE_BIN` to the installer's
  chosen native Node. A direct launch or hook under launchd's minimal `PATH`
  resolves `${PNPM_HOME:-$HOME/Library/pnpm}/bin/node` instead. There is no
  fallback to NVM, npm or Homebrew-managed Node, and the installer never
  creates or rewrites `~/.zprofile` to modify the login shell's PATH.
  If Node is missing or outdated, provision it from the repository root with
  `pnpm runtime set node "$(cat .node-version)" -g`
  and rerun the installer.
- Keep OAuth/PAT/API credentials outside the repository. On macOS, store `MINIMAX_API_KEY`, `LATTICE_API_KEY`, `CONTEXT7_API_KEY`, `GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY`, `AUTODEV_CHATGPT_TUNNEL_API_KEY`, and `AUTODEV_GITHUB_TOKEN` in macOS Keychain via `/usr/bin/security` (or `node runtime/src/platform/install-state.ts keychain set <NAME>` reading from stdin); explicit environment variables always override Keychain. Normal runs of `scripts/install.sh` check that required API keys (`MINIMAX_API_KEY`, `CONTEXT7_API_KEY`) are present in macOS Keychain without modifying Keychain or migrating `.env` automatically (and `scripts/install.sh --check` reports missing Keychain items or leftover plaintext entries in `$CODEX_HOME/.env`). Each secret is injected only into processes that require it (`MINIMAX_API_KEY` into the Model Router and `mcode`, `LATTICE_API_KEY` into a Lattice turn's executor, `CONTEXT7_API_KEY` into roles enabling `context7`, `AUTODEV_CHATGPT_TUNNEL_API_KEY` into `tunnel-client`, and `AUTODEV_GITHUB_TOKEN` into the GitHub MCP backend only, with server-side resolution for the Control API). Background services keep other internal router/bridge credentials in mode-0600 `$CODEX_HOME/.env` and `$CODEX_HOME/openlit-secrets.env`.
- Treat proxy and router logs as local-only operational data. The Model Router's
  launchd service is the canonical supervisor when loaded; the typed
  session-start platform owner refuses to start a duplicate unmanaged process
  on port 4100 and serializes concurrent invocations through an atomic private
  lock directory at `$CODEX_HOME/run/codex-model-router.ensure.lock.d`.
- All router operational state (launchd stdout/stderr logs, the fallback
  pid/log files, the ensure lock) lives under `$CODEX_HOME/run/` which the
  installer creates with mode 0700. Override individual paths with
  `CODEX_MODEL_ROUTER_FALLBACK_LOG`,
  `CODEX_MODEL_ROUTER_FALLBACK_PID_FILE`, and
  `CODEX_MODEL_ROUTER_ENSURE_LOCK` when sandboxing requires a different
  writable location.
- Liveness vs readiness: `GET /health/liveliness` (or `/health`) returns
  HTTP 200 when the router's HTTP server is bound; use it only as a liveness
  probe. `GET /health/readiness` returns HTTP 200 while the router accepts
  work and HTTP 503 while it is draining. `GET /status` remains the detailed
  diagnostic surface for per-provider health, cooldown countdowns, active
  request counts, and the router instance ID — use it to decide whether an
  upstream is usable and to correlate a turn's request header across
  restarts. The canonical `pnpm autodev -- operations get-router-status --json`
  read projects the operational fields over the CLI, MCP and HTTP surfaces.
  A provider failure without an HTTP response has a null status; a null
  concurrency denial means no denial has been recorded. Neither is a schema
  error, and an omitted field remains unobserved.
  In the managed Router worker, diagnostics and the authenticated operation
  read the same current in-process status source, withdrawn on retirement.
  The standalone CLI uses the configured Router HTTP endpoint instead of
  attempting to dial a worker's unassigned bind port.
- Prefer `ensure-*` scripts for idempotent setup and the `diagnose-*` scripts for evidence before changing provider routing.
- The retired router HTML dashboard is not an operational surface. Use the AutoDev/OpenLIT **Usage** console for historical/aggregate observability and `http://127.0.0.1:4100/status` for raw live router state. Inspect that state through the typed entrypoint with `pnpm autodev -- router status`; use `node runtime/src/cli/router-status.ts` for the detailed report (or add `--json` for machine-readable output). It reports observed session-limit, throttling, quota, capacity, timeout, and availability failures; it cannot query an upstream provider's private quota dashboard. Antigravity CLI turns allow up to 15 minutes by default (override
  with `AGY_PRINT_TIMEOUT` when needed). Router counters and recent events are
  persisted in `$CODEX_HOME/codex-router-state.json`; response headers and
  structured router events provide per-request
  correlation without logging prompts or credentials.

The tracked configuration enables network access for workspace-write sessions
so agents can query approved localhost diagnostics such as the model router.
Read-only roles use a broader filesystem policy only to inspect runtime state
such as `~/.codex`; their role instructions still prohibit edits outside the
active repository.

### Execution contract

The versioned execution contract is `config/execution-contract.json`.
It is generated by `runtime/src/config/render-execution-contract.ts` from the role
subagents' `autodev` sections plus the root MCP declaration. Runtime consumes it for role kind, the sandbox a role
declares, expected MCP/skill capabilities, and adapter spawn-tool metadata. Canonical role prose is each
role subagent's body, delivered verbatim as the role's system prompt. A provider integration must report missing capabilities rather than silently substituting a different workflow. The installer fails when the generated contract drifts from the role subagents. The root orchestrator's declaration is `.rulesync/subagents/orchestrator.md` (`kind: orchestrator`); it is never
delegated to as a child role. A child must be resolved through the canonical role and workspace contract, with exact effective MCP/skill grants. The XACPX-only delegation target does not depend on native Codex child inheritance. Skill paths and grants are derived by Runtime, not trusted from agent-supplied spawn prose.

### Role capabilities and read-only isolation

AutoDev runs Codex without OS-level `sandbox_mode` (`default_permissions = ":danger-full-access"` in `.rulesync/permissions.jsonc`) and enforces per-role access directly at the tool, MCP, and hook boundaries:

- Read-only roles declare `autodev.readOnly: true`, and shell-free roles (`browser-tester`, `playtester`, `playtest-analyst`) declare `autodev.shell: false` and restrict MCP tools through each grant's `tools` allowlist.
- Read-only roles with file access (`explorer`, `docs-researcher`) pass `AUTODEV_MCP_READ_ONLY` to `filesystem` MCP (`--read-only`), which removes file-mutation tools from the server schema, while `runtime/src/hooks/role-sandbox.ts` + `runtime/src/agents/read-only-policy.ts` enforce the read-only shell allowlist in `PreToolUse`.
- ACP Runtime evaluates `session/request_permission` against the effective role/read-only contract; the gateway target requires matching server-side tool and workspace enforcement for all callers. Do not rely on a provider-specific header or direct launch path as the only security boundary.

- `runtime/src/hooks/role-sandbox.ts` is a Codex `PreToolUse` hook. Codex runs
  a hook for every tool call, inside the thread that made it, and the hook is
  told the role of that thread. The hook refuses the calls a read-only role
  may not make, with `permissionDecision: "deny"` and the reason the model
  reads back.
- `runtime/src/agents/read-only-policy.ts` is the policy the hook applies. It
  is an allowlist: a command is permitted when every command in it is a
  command that cannot write, and the shell's write-capable constructs --
  redirection, command substitution, environment overrides -- are refused
  outright. `git` and `gh` are allowed only in their reading forms, `curl`
  only for a read method, and a program run by path has to live in a system
  directory the agent cannot write to. A denylist would have to know every
  command that can write, and the next interpreter or script runner would be
  a hole in it.
- The hook is registered in `.rulesync/hooks.jsonc` and materialized to
  `$CODEX_HOME/src/hooks/role-sandbox.ts`.
- The same projected hooks also run in unrelated native chats -- a Claude
  Code, Copilot or Antigravity chat opened in this repository -- whose
  `agent_type` is the host's own subagent name, not an AutoDev role. Every
  hook therefore classifies its session origin first
  (`runtime/src/hooks/hook-payload.ts`, `HookSessionOrigin`): `runtime` when
  the Runtime launched the provider process (`AUTODEV_SESSION_ID` and
  `AUTODEV_AGENT_ROLE` in its environment), `enrolled_root` when the hook
  runs under AutoDev's Codex projection (every command in
  `$CODEX_HOME/hooks.json` carries `--client=codex`; the session is the
  orchestrator whatever model it runs), and `unmanaged` otherwise.
  The role sandbox, the orchestrator git-history policy and the file-surface
  refusal apply only to `runtime` and `enrolled_root` sessions; an
  `unmanaged` session has no AutoDev role and is never governed. Within an
  AutoDev session a role the contract does not declare still fails closed as
  read-only, and a child thread reporting a write-capable role cannot widen a
  Runtime-launched read-only session. Denials record the origin in
  `hooks.log` (`"origin"`).

The root orchestrator is subject to the same role-aware policy regardless of host. Existing `runtime/src/agents/orchestrator-policy.ts` restricts Git history access; scoped regression investigations belong to an authorized child. The hook applies that restriction, in an AutoDev session, to an explicitly reported or Runtime-assigned `orchestrator` role or the exact `autodev/orchestrator` alias on an otherwise role-less native turn; a concrete model name or missing role does not imply orchestrator status. This is a restrictive policy signal, never a role grant. Native provider shell and file gates are defense in depth. ACP permission handling and the gateway/backend must enforce effective role and workspace bounds independently; provider hooks alone are not an OS security boundary.

A workspace whose catalogue entry says `"delivery": "github-pr"` also refuses `git push` and `gh pr merge` from a shell, for every role: the root pushes `autodev/<name>` branches with the `git_push` command tool. Set it with the Console's **Finished work** field on Workspaces. Without the field, a workspace commits to its base branch and nothing here applies.

A role-scoped run receives only the authorized sandbox and tool grants. The provider's actual enforceable restrictions must be verified; unsupported restrictions fail closed. Network access follows the effective policy, not a client-controlled header.

The Console's role capability matrix publishes both answers: the sandbox a
role runs in (the effective mode) and the sandbox it declared. A role whose
declaration the session narrowed shows the narrowing rather than folding it
away.

### File surface hook

Files are read and edited through the `filesystem` MCP server
(`@modelcontextprotocol/server-filesystem`), on every provider. Use the
Commands MCP's `delete_file` and `delete_directory` tools for explicit
workspace deletions; see "File interaction surface" in
`docs/autodev-console-target-state.md`. Codex runs on
its own bundled model catalog, which offers `apply_patch`, and Codex 0.171
offers `view_image` whatever `[tools] view_image` or the model's input
modalities say. Neither can be removed by configuration, so
`runtime/src/hooks/file-surface.ts`, a `PreToolUse` hook registered in
`.rulesync/hooks.jsonc` for `apply_patch|view_image`, refuses both with the
`filesystem` tool to use instead (`read_media_file`; `edit_file` or
`write_file`). Refusals are recorded with `"hook":"file-surface"` in
`hooks/hooks.log` under the active Runtime state home. The log uses
`$AUTODEV_HOME` when set, otherwise `$CODEX_HOME` when set, and defaults to
`~/.autodev`. The refusal is AutoDev's policy for AutoDev sessions only: an
`unmanaged` native chat that shares the projected hook keeps its host's own
file tools, because it was never offered AutoDev's `filesystem` server.

The file-surface hook, agent permission checks, and native web and delegation
checks use the same tool-name normalization from
[`runtime/src/shared/tool-names.ts`](../runtime/src/shared/tool-names.ts).
Each policy decides which normalized names it matches.

The skill-read classifier owns tool argument parsing, path resolution, and
matching against installed skill roots. The hook calls `identifySkillRead`
to attribute the request, then reports the observation to the Runtime.
[Skill-read classifier](../runtime/src/shared/skill-reads.ts)

The existing launcher accepts `AUTODEV_MCP_WORKSPACE` and `AUTODEV_MCP_READ_ONLY=1` from trusted execution context, adds `--confine-roots` and the approved skill roots as `--read-only-dir`. In the mandatory gateway target, these are gateway/backend launch parameters, not client-controlled grants.

### Rulesync shared configuration

`.rulesync/` is the only tracked Rulesync input, and nothing Rulesync generates is tracked as a test fixture. The repository projections use `codexcli`, `claudecode`, `copilot`, and `antigravity-cli`; the separate `copilotcli` target is used for user-level MCP generation. `rulesync.jsonc` is the only RuleSync configuration, and it declares the features **per target** rather than one list for all of them, because a shared output tree needs a single writer. `.agents/skills/` is read by Codex CLI and Antigravity CLI alike: two targets writing it would have to produce byte-identical files, and a skill whose frontmatter one client reads and the other ignores -- `user-invocable` in the `quota-axi` skill, which Antigravity turns into `disable-slash-command` and Codex ignores -- makes that impossible, so the check reports the tree as drifted on every run. The `codexcli` target therefore owns `.agents/skills/` and the `antigravity-cli` target owns the commands projected into the same directory; the `codexcli` target owns no `hooks`, because Codex hooks are written only at user level. A Rulesync run that names its features or targets replaces this per-target map with a flat selection, and a flat selection cannot express "this target owns that feature", so the Runtime runs the whole configuration and lets Rulesync resolve the owners from the map. `rulesync.jsonc` also declares the output root per target, so each target's projections are named in the configuration instead of being implied by a single shared root. A hook in the shared `hooks` section reaches every target, and a per-target section **replaces** the shared section for the event it names rather than adding to it: a `codexcli.hooks.preToolUse` entry leaves Codex without the shared `PreToolUse` hooks, so a hook that belongs to one host only has to be listed there together with the shared ones it needs. **Current state:** its project-mode generation covers repository projections that have reached parity. AutoDev's roles are canonical RuleSync subagent sources (`.rulesync/subagents/*.md`), but each declares `targets: []` and the `subagents` feature stays disabled: roles run only through XACPX, never as provider-native subagents, and the execution contract is rendered from their `autodev` section. The `permissions` feature is not currently enabled. **Target:** move every losslessly representable agent-facing definition into canonical RuleSync sources, then delete the duplicate native authority only after field-level and runtime parity is proven. Do not add another AutoDev-specific declarative schema during that migration.

**Drift gate.** RuleSync's own `--check` mode decides whether a tracked
projection is current, and `tests/rulesync-config.test.ts` runs it and fails
when a tracked projection drifted. The generated trees are untracked, so only
a tracked projection matters there; the check reads the same `rulesync.jsonc`
the installer does, so the gate and the installer agree by construction. After
editing anything under `.rulesync/`, regenerate and then check:

```bash
node_modules/.bin/rulesync generate --config rulesync.jsonc
node_modules/.bin/rulesync generate --config rulesync.jsonc --check
```

**Test expectations.** The suites derive their expectations from the
canonical sources rather than from copies of them, so an ordinary content edit
does not need a matching test edit. [`docs/testing-conventions.md`](testing-conventions.md)
states the conventions and the shared helpers they use.

`.rulesync/rules/overview.md` is the canonical source for repository-wide agent instructions. RuleSync targets only `agentsmd` for this rule and generates the tracked root `AGENTS.md` projection, which Codex, Antigravity, and Copilot (cloud agent, code review, CLI, VS Code chat) read natively. `CLAUDE.md` remains a symlink to the projection for Claude Code. Copilot Chat on github.com reads only `.github/copilot-instructions.md`, which is intentionally absent. `tests/agent-instructions.test.ts` and `tests/rulesync-rules.test.ts` guard the ownership and generated output.

`.rulesync/mcp.jsonc` is the canonical MCP backend source; use the Rulesync version pinned by `package.json`. The `xacpx` MCP is declared here and the existing launcher runs its native `mcp-stdio` entrypoint. Its exposure is role-scoped. The canonical target requires all provider-facing MCP projections to reference the shared gateway, including XACPX; the direct launch projections below describe the existing materialization path until cutover:

- **Claude Code, Copilot CLI, Antigravity:** for each of `claude`, `copilot`, and `agy` that is installed, `rulesync generate --global --features mcp` writes `~/.claude.json`, `~/.copilot/mcp-config.json`, or `~/.gemini/config/mcp_config.json`. `claude` and `agy` are looked for on `PATH`; `copilot` is looked for the way its bridge looks for it, so a CLI installed under a version manager counts as installed. Rulesync keeps every non-MCP key in those files but owns their server lists: a server you add by hand is removed on the next install and reported as drift by `--check`. Add personal servers to `.rulesync/mcp.jsonc` instead.
- **Antigravity sessions:** when the Antigravity app, CLI or IDE has a data directory in `~/.gemini`, the installer adds one named entry, `autodev-native-session`, to `~/.gemini/config/hooks.json`, the user-level hook file all three read. It reports when a session starts, works and waits, so the Console can list it from any folder; the host is named by the data directory in the hook's payload. No prompt, path or tool detail is sent. Other entries are kept, `--check` reports drift, and `"enabled": false` cannot be kept on this entry because the next install restores it.
- **Managed Antigravity session data:** each session AutoDev runs through `agy` keeps its record in its own `~/.gemini/autodev-acp-<digest>` directory. A directory that nothing wrote to for seven days, and that no running process names, is removed; the check runs at most once a day, when a managed Antigravity session starts. The app's, CLI's and IDE's own directories are never touched.
- **Codex:** Rulesync's global output ignores `CODEX_HOME`. The installer therefore generates the Codex projection into a temporary root, and the composer merges its servers into `$CODEX_HOME/config.toml`, keeping any server you added there. The role renderer and execution-contract builder read the same projection.
- **MiniMax Code (`mcode`):** the provider runs against the AutoDev-managed MiniMax Code profile in `$AUTODEV_HOME/providers/mcode`, handed over through `MINIMAX_DATA_DIR` (MiniMax Code resolves its profile from `--data-dir`, `MINIMAX_DATA_DIR`, `MAVIS_DATA_DIR` or `~/.minimax`; it never reads `MCODE_HOME`). The profile is generated from the canonical `.rulesync/` sources with stock RuleSync targets -- `agentsmd` writes the profile `AGENTS.md`, `claudecode` writes the profile `hooks.json` and `permission.json` -- and `config.yaml` links to the operator's model configuration, but the managed profile owns a separate private `auth/` directory. Sign in once with `MINIMAX_DATA_DIR="${AUTODEV_HOME:-$HOME/.autodev}/providers/mcode" mcode login --region global`. Managed ACP launches select the same global region (`MAVIS_REGION=en`); `install --check` checks only that region's sign-in state. Never link or copy the operator's credentials. The profile holds no MCP configuration on purpose: the role's authorized MCP servers are injected into the ACP session from the execution contract, and MiniMax Code merges session servers over profile servers by name, so a profile-level list would expose servers to roles that do not hold them. MiniMax Code discovers the canonical skills and instructions without a MiniMax-specific projection: it reads `$HOME/.agents/skills/`, `$HOME/.claude/skills/` and `<workspace>/.agents/skills/` (the shared RuleSync skill projections), `<workspace>/AGENTS.md`, and the profile `AGENTS.md`. Two projections are translated here because RuleSync cannot express them for this product: MiniMax Code rejects a hook matcher that carries an inline case-insensitive flag, so the canonical matchers are projected onto MiniMax Code's tool names, and MiniMax Code's native permission rules are `permission.json` v2 entries rather than Claude's rule strings, so the canonical deny list is projected into that shape. Only the deny rules are projected: an allow rule in MiniMax Code's engine answers a tool call without asking the ACP client, which would take the role contract out of the decision.
- **Standalone MiniMax Code desktop/CLI:** the installer enrolls the operator's own profile (`~/.minimax`, read by the MiniMax Code desktop app and the standalone `mcode` CLI) from the same rendering of the canonical sources, through `reconcileMcodeProfiles()` in `runtime/src/platform/mcode-profile.ts`; `install --check` verifies it read-only. Enrollment merges and never replaces: the canonical rules go into a delimited `<!-- BEGIN AutoDev canonical rules ... -->` block in `~/.minimax/AGENTS.md` (operator text outside the block is preserved, and a result over MiniMax Code's 32 KB global-instruction limit is refused rather than truncated), the canonical hooks (session bootstrap, command policy, skill-read telemetry, role sandbox) are merged into `~/.minimax/hooks.json`, and the canonical deny rules are merged into `~/.minimax/permission.json` while the operator's allow/ask rules and own deny rules stay. Which hook groups and deny rules AutoDev contributed is recorded in `$AUTODEV_HOME/providers/mcode-operator-enrollment.json` (never inside `~/.minimax`), so a later reconciliation retires only AutoDev's own former contributions. Skills need no write there: MiniMax Code reads `~/.agents/skills` and `~/.claude/skills` natively. An operator choice enrollment would have to override -- user hooks explicitly disabled, dormant operator hooks that enabling would switch on, a non-JSON document, a permission schema other than v2 -- is reported as a conflict and left unchanged. A missing `~/.minimax` is not created, and a managed profile or enrollment record that overlaps the operator profile (lexically or through symlinks) is rejected. `auth/`, history, `config.yaml` and `mcp.json` are never touched (model-API providers such as Lattice run in AutoDev's own `$AUTODEV_HOME/providers/mcode-model-api` profile, not the operator's): `~/.minimax/mcp.json` stays operator-owned until the shared-gateway cutover replaces direct launches with `run-autodev-mcp.sh <server>` adapters; a missing `xacpx` entry there is not evidence that managed ACP injection failed. Do not copy a privileged MCP inventory into either profile or add direct-launch servers as a workaround. MiniMax Code 3.1 has no native OpenTelemetry exporter, so standalone telemetry is limited to what the shared hooks record.
- **Other native apps and IDEs:** Existing global CLI projections may be consumed by desktop or IDE hosts sharing the same native harness, but that is not proof of enrollment, role isolation or telemetry. Qualify the installed host's actual configuration locations, plugin support and event schemas before enabling its integration. Preserve unrelated settings, credentials and history. See the canonical [unified client integration target](autodev-console-target-state.md#unified-desktop-ide-cli-and-external-agent-integration); current gaps and cutover evidence belong in the migration tracker.
- MCP generation passes its settings as flags, because a Rulesync config file with `global: true` generates nothing.

The suites generate from `.rulesync/` into temporary roots:

- `tests/rulesync-mcp.test.ts` checks that the Codex projection and each user-level file list exactly the servers `.rulesync/mcp.jsonc` declares for that tool, that non-MCP keys survive, and that `--check` catches edited or extra servers.
- `tests/rulesync-hooks-shadow.test.ts` checks the five command hooks across SessionStart and PreToolUse, and that the declaration carries no per-target override. Rulesync omits `SessionStart` for Copilot and omits Codex-only fields such as `prevent_idle_sleep`; the tests freeze each target's actual projection.
- `tests/rulesync-commands.test.ts` checks the `.rulesync/commands/*.md` catalog: Data reads every canonical file, Runtime selects only `codexcli` and wildcard targets (including RuleSync's default target), the Rulesync projection contains exactly those commands with description-only frontmatter (no `targets` leak), the project-mode projection writes the whole catalog to Claude Code, Copilot, and Antigravity CLI, and real materialization preserves prompt bodies, reconciles stale files, reports changed prompts, and is idempotent.

AutoDev scripts remain the hook implementations, while Rulesync owns declarations. The installer materializes the generated projections in the active repository and validates them with `--check`; no duplicate hook declarations remain in `config.autodev.toml`. `.rulesync/permissions.jsonc` is the canonical portable permission source, with generated Codex and Antigravity permission/command-rule projections where supported. The role execution contract and runtime enforcement remain responsible for restrictions that are not expressible losslessly in those projections. After changing `.rulesync/`, `rulesync.jsonc`, or the pinned Rulesync version, run the same suites CI runs:

The [read-only Console configuration target](autodev-console-target-state.md#read-only-rulesync-configuration-views) applies to Skills, Hooks, Prompts/Commands and Permissions. Inspect the rendered values or actual JSONC/native source; change the canonical repository files and run the standard installer/reconciliation and `--check`. Do not use a generated client file or a legacy Console mutation as a configuration authority.

```bash
node --test tests/rulesync-mcp.test.ts tests/rulesync-hooks-shadow.test.ts tests/rulesync-skills.test.ts tests/rulesync-permissions-inventory.test.ts tests/rulesync-commands.test.ts tests/rulesync-rules.test.ts
```

Rulesync does not replace AutoDev's live hook enforcement or role filtering. `.rulesync/skills/` is the single tracked source for every AutoDev-authored skill, and external curated skills declared in `rulesync.jsonc` (`sources`) and locked in `rulesync.lock` (the GitHub sources) and `rulesync-npm.lock.json` (the npm sources) are materialized under gitignored `.rulesync/skills/.curated/` via `pnpm exec rulesync install --frozen --silent`. The generated repository skill folders each tool discovers inside AutoDev (`.github/skills/` for Copilot, `.claude/skills/` for Claude Code, `.agents/skills/` for Codex) are untracked Rulesync output combining both local repository skills and curated skills; `.agents/skills/` also holds the Antigravity CLI command surface, which is the same directory. The installer installs frozen sources from both lockfiles and generates the projections by running the pinned `node_modules/.bin/rulesync` with `rulesync.jsonc` (run `pnpm install --frozen-lockfile` first). Its `--check` reports edited, stale, or missing copies. `.gitignore` lists the first two as well as `/.rulesync/skills/.curated/` (while tracking `rulesync.lock` and `rulesync-npm.lock.json`). The installer writes the exclusions for the generated outputs to `.git/info/exclude` instead, by running `rulesync gitignore`: the repository's `rulesync.jsonc` routes them there with `"gitignoreDestination": "gitexclude"`, which keeps them out of the tracked `.gitignore` and keeps `.agents/skills/` loadable, because Antigravity does not load skills from a gitignored `.agents/skills/`. That block also lists the rule projections, so the tracked `.gitignore` re-includes `AGENTS.md` and `CLAUDE.md`: Git reads `.gitignore` before the exclude file, and an ignore rule for a tracked file still hides it from every tool that walks the tree with Git's ignore rules applied. Copilot's cloud agent installs frozen sources and generates its folder in `copilot-setup-steps.yml`. Each skill's Rulesync `targets` frontmatter selects its folders. Repository-only skills such as `autodev-request-capture`, `autodev-session-diagnostics`, and `opentelemetry` — as well as the external curated skills in `.rulesync/skills/.curated/` — keep the default targets (`["*"]`) and reach every tool, with their bundled scripts (if any). `ccc`, `lsp-mcp-server`, and `orchestration` target only `copilot`, because Copilot's cloud agent has no user level. The remaining skills target nothing, because they already reach local tools at user level and a repository copy would list them twice. Repository-only skills are never installed at user level. Tools that read the repository without running setup, such as github.com Copilot chat and code review, see no repository skills. `tests/rulesync-skills.test.ts` generates the folders fresh and freezes that exposure. The installer symlinks every skill that declares `targets` (the user-level set `runtime/src/platform/user-level-skills.ts` reads from the frontmatter) from `.rulesync/skills/` into `$HOME/.agents/skills/` and `$HOME/.claude/skills/`, and Antigravity continues to use its explicit `include_only` registration. Claude Code roots discover the same canonical skills through their native user skill directory. Hook declarations are Rulesync-owned and generated into each provider's active repository location; AutoDev continues to own the implementation scripts. Codex's `prevent_idle_sleep` field is a known projection limitation, Copilot drops matcher-bearing `SessionStart` hooks, and Antigravity omits `SubagentStart`/`UserPromptSubmitted`. A skill may also show what another skill could look like: such an example names files on purpose that the skill does not ship, so `tests/rulesync-skills.test.ts` ignores the paths inside a `<!-- skill-example -->` … `<!-- /skill-example -->` region, and a skill that names a file it does not ship has to mark it as one.

The target Console Skills detail is read-only, showing the canonical `.rulesync/skills/<name>/SKILL.md` as rendered content and actual source. Edit canonical files in the repository, not the Console. The older revision-checked Console source/assignment writers are pending retirement. For source edits, regenerate and verify the same projections with:

```bash
node_modules/.bin/rulesync generate --config rulesync.jsonc
node_modules/.bin/rulesync generate --config rulesync.jsonc --check
```

Copilot execution now uses its native ACP CLI rather than a separate Responses proxy. Do not provision or reload the removed Copilot bridge as a prerequisite; confirm the current executable, provider authentication and ACP session readiness.

Codex (`@openai/codex`), Claude Code (`@anthropic-ai/claude-code`),
Copilot (`@github/copilot`) and MiniMax Code (`@minimax-ai/code`) are exact-version
production dependencies in `runtime/package.json` and `pnpm-lock.yaml`.
The installer deploys them with the Runtime dependency closure. Their package-owned
executables are resolved by `runtime/src/shared/executables.ts`, which is shared
by provider launchers and version probes. The Runtime Node is supplied on `PATH`
for JavaScript entry points. Global installations do not take precedence or act
as fallback. Explicit `CODEX_BIN`, `CLAUDE_BIN`, `COPILOT_BIN` and `MCODE_BIN`
overrides remain available; an invalid override is not silently ignored.
The workspace build allowlist permits Claude Code's native executable installation
and MiniMax Code's native SQLite installation. The same AutoDev installer
bootstraps Antigravity (`agy`) via Google's official HTTPS installer when absent
or unreadable, then verifies `--version`. Because Google publishes no exact-version
installation, AutoDev keeps `agy` on the newest release instead of pinning it: every
`pnpm run install:autodev` runs the vendor's `agy update` on an existing
`~/.local/bin/agy` (about 1 s and a no-op when it is already current; stop active
Antigravity sessions before installing) and verifies the resulting version.
`AGY_CLI_PATH` selects an operator-owned executable that AutoDev validates but never updates.
`AUTODEV_SKIP_AGY_INSTALL=1` opts out of installation and dependency checks. The vendor
installer may configure the shell PATH; AutoDev itself resolves the absolute path.

The `github` MCP server is GitHub's official `github-mcp-server`, a native Go
binary rather than a Runtime package. AutoDev pins one release and the SHA-256
digest GitHub publishes for each platform archive (`GITHUB_MCP_RELEASE` in
`runtime/src/shared/executables.ts`: 2.4.1 for darwin arm64/x64, linux
arm64/ia32/x64 and win32 arm64/ia32/x64). The installer downloads the archive
from the `github/github-mcp-server` release with Node's built-in `fetch`
(every redirect hop must stay HTTPS; no `curl` is needed, so minimal hosts such
as Debian slim and Alpine install the same way), refuses it unless its digest
matches, extracts it with `tar` and publishes the binary by one
rename to `$AUTODEV_HOME/tools/github-mcp-server/<version>/github-mcp-server`
(`.exe` on Windows), removing release directories it installed earlier. The
launcher and `--check` resolve only that versioned path: a copy on `PATH` or in
Homebrew's prefix is never adopted, since its version and provenance are
unknown, and a Homebrew copy installed earlier is left to its owner. Upgrading
changes the version and every digest together.
`AUTODEV_GITHUB_MCP_BIN` selects an operator-owned executable; an override that
is not executable is an error, never a fall-through to another copy.
`AUTODEV_SKIP_GITHUB_MCP_INSTALL=1` opts out of installation and the check. The
server runs as `github-mcp-server stdio --toolsets context,repos,issues,pull_requests,users`,
the server's own default set, named so that a release changing its default cannot
change the granted surface. It acts only with `AUTODEV_GITHUB_TOKEN` from the
runtime secrets (explicit process environment, then macOS Keychain service
`AUTODEV_GITHUB_TOKEN`, then `$CODEX_HOME/openlit-secrets.env`),
passed to it as `GITHUB_PERSONAL_ACCESS_TOKEN`; an inherited `GITHUB_TOOLSETS`,
`GITHUB_TOOLS`, `GITHUB_READ_ONLY` or `GITHUB_PERSONAL_ACCESS_TOKEN` is dropped.
Without the token the server does not start (the launcher exits 2): there is no
`gh auth` or OAuth fallback. Only the `github-worker` role enables it. The gateway
resolves the token in its trusted process and supplies it only to the GitHub
backend at discovery and execution; generated manifests never contain it.
The installer warning reports resolution failure, not GitHub authentication or
permission validation. Store the token as a generic-password Keychain item with
the service name `AUTODEV_GITHUB_TOKEN`, then rerun the installer.

Playwright's Chromium is a browser build in Playwright's own cache, not a
package, so no package manager installs it. The installer adopts the revision
the Runtime's pinned `playwright-core` launches, or runs that package's
`install chromium` when the revision is missing, and `--check` reports whether
it resolves. Visual playtesting drives this revision, and the Console's
`@playwright/test` reads the same catalog version, so its browser acceptance
(`pnpm --filter @simulatorlife/autodev-console run test:playtesting:browser`, which
runs the same install step first) uses it too. CI provisions browser and OS
dependencies through the Console-owned `acceptance:install` script and
runs `test:acceptance` through that same workspace; the local convenience
script also invokes `test:acceptance` after provisioning. A browser left by an earlier
Playwright release is never adopted in its place: after a Playwright upgrade,
run the installer again (or
`node runtime/src/platform/dependencies.ts install-playwright-chromium`).
`AUTODEV_SKIP_PLAYWRIGHT_CHROMIUM_INSTALL=1` opts out of installation and the
check.

The installer provisions `CODEX_ROUTER_OPENCLI_API_KEY` the same way for the
opencli bridge (`com.codex.opencli-proxy`, `127.0.0.1:4004`), which the Router
and `run-autodev-opencli-proxy.sh` both load. opencli itself is not a global
install: it is the Runtime's pinned `@jackwener/opencli` dependency, installed
by `pnpm install --frozen-lockfile` and reached from the installed tree through
its `node_modules` link, so launchd's `PATH` never decides which opencli runs
(`OPENCLI_BIN` overrides it). Its pnpm `postinstall` (shell completions only)
is not needed.

OpenCLI uses the upstream **Browser Bridge extension** in your normal Chrome
profile. Install and enable the official OpenCLI Browser Bridge extension in
the profile you authorize for provider execution. Keep only that profile's
bridge connected; if the daemon cannot identify one compatible profile,
AutoDev refuses execution. Sign in to ChatGPT and Gemini in that profile
through their normal site workflows, and manually complete any required
security verification. AutoDev never copies credentials or selects a different
browser in response to a site challenge.

The upstream daemon and extension own the provider adapter tabs and enforce
per-site slot admission. Ordinary tabs, including enrolled ChatGPT goal tabs,
are not provider execution targets. AutoDev owns role authorization, process
supervision and execution settlement. Its installer does not provision a second
Chromium installation or start or close your browser.

Source migration is in progress: the provider runner uses the native
transport. An authorized Gemini turn reuses the model list already read during
native model selection. The operator's provider Check action can bootstrap or
refresh that listing in an owned adapter tab. Background refreshes only consume
recent observations, preserve their original observation time, and report
stale/unavailable when those expire. Live concurrency, authenticated turns,
and discovery still require qualification. Existing dedicated browser data is
not migrated or deleted automatically.

When the selected browser is signed in to several Google accounts, set
`OPENCLI_GEMINI_ACCOUNT` to an account that has Gemini enabled in
`$CODEX_HOME/.env`; otherwise Gemini may open under an account without app
access:

```bash
echo 'OPENCLI_GEMINI_ACCOUNT=you@example.com' >> ~/.codex/.env
```

```bash
node runtime/node_modules/@jackwener/opencli/dist/src/main.js doctor
```

```bash
node runtime/node_modules/@jackwener/opencli/dist/src/main.js chatgpt status
```

Provider readiness reports whether the compatible Browser Bridge and selected
profile are connected. This is transport readiness, not proof of site login or
available model quota. If a command reports an authentication gate, human
verification, or unavailable composer, inspect the normal browser and complete
the site's requirements yourself; AutoDev must not replay an uncertain turn.

**Provider turns do not need a visible tab.** A managed turn runs in a
background tab of the automation window, and nobody has to be looking at it.
The patched ChatGPT adapter chooses the model, reasoning level, tool and app by
pressing the site's own controls from inside the page. It dispatches the
pointer, mouse and key events a person's input would, at the point a native
click would land, and the page handles them whether or not its tab is shown.
OpenCLI's native-input guard still refuses CDP input on a hidden page. It is
neither spoofed nor bypassed; the selections no longer use native input.
Typing the prompt already fell back from native typing to the page's own
editing commands. If a turn still reports "Native input requires a visible
browser page", it came from a command outside this path; do not retry a
possibly submitted turn.

**What an OpenCLI change has to refresh.** The site adapters come from the
pinned Runtime dependency. Its upstream daemon and extension are shared by
managed provider commands and ordinary enrolled ChatGPT goal tabs, but their
tab ownership is distinct. A dependency change is applied with
`pnpm install --frozen-lockfile`; the normal AutoDev installer deploys the new
Runtime release and reconciles the proxy. Do not stop the shared daemon during
active provider work or enrolled goal continuation. Qualify the new release
with normal operator-authorized sessions before retiring the old installed
generation.

The OpenCLI proxy has its own authenticated, replay-safe maintenance v2 contract.
Status observes the exact service incarnation and its current open-cycle
challenge without acquiring a lease. A conditional drain closes fresh admission
only with zero observed browser work and the matching challenge/caller nonce;
existing result lookup and settlement remain available. A release, lease expiry,
or its definite pre-admission refusal spends that challenge, so a delayed request or
confirmation cannot reacquire it. Replacing the process requires the exact live
incarnation's unexpired proof, not a PID or health response alone. An older or
unverifiable proxy remains running until safely coordinated maintenance; a lost
reply cannot authorize a restart or replay of browser work.

Every normal install also reconciles the shared MCP gateway service
(`com.codex.autodev-mcp-gateway`, Supergateway plus the backend pool on
`127.0.0.1:3312`, one authenticated ChatGPT surface at `/chatgpt/mcp` that
serves every published role, each call as its conversation's bound role).
It runs whether or not the optional ChatGPT tunnel is
enabled; disabling the tunnel never stops it. Its workspace and roles come
from `AUTODEV_MCP_GATEWAY_WORKSPACE`, `AUTODEV_MCP_GATEWAY_ROLE` and
`AUTODEV_MCP_GATEWAY_ROLES` (see [ChatGPT Secure MCP
Tunnel](chatgpt-secure-mcp-tunnel.md)), and `install --check` verifies its
readiness.

For a live Desktop session, use `--materialize-only` to synchronize hooks,
role subagents, MCP launchers, and rendered LaunchAgents without cycling any running
service:

```bash
bash scripts/install.sh --materialize-only
```

Run the normal installer later, when no active task depends on the local router,
to restart the supervisors and load the new runtime code.

## AutoDev Console and OpenLIT local operations

These are current local/operator entry points. Product, UI, ownership, and migration requirements remain authoritative in [autodev-console-target-state.md](autodev-console-target-state.md) and [autodev-console-migration.md](autodev-console-migration.md).

### One-command development startup

`pnpm run dev` is the one-command entrypoint to start the AutoDev Console together with the required local OpenLIT and ClickHouse Usage telemetry stack:

```bash
pnpm run dev
```

Before launching the Next.js dev server (on port 3300 by default), `pnpm run dev` validates the Control API and coordinates the Console's backend dependencies:

- **Secret synchronization:** Ensures `console/.env.local` is materialized from the canonical secrets in `$CODEX_HOME/openlit-secrets.env`, updating it only when missing or out of sync.
- **Backend reconciliation:** Checks Docker Engine, then invokes the canonical `scripts/openlit/up.sh` on every `pnpm run dev`. The locked image is reused when its pinned source/patch hash is unchanged, and Compose idempotently recreates only services whose image, environment, or bind-mounted config fingerprint changed. ClickHouse and OpenLIT readiness are checked after reconciliation; unchanged services and persistent volumes are preserved.
- **The install reconciles the same stack:** `autodev install` restarts the supervised Console, whose launcher verifies the Runtime and Usage contracts before it serves a page — so the install brings the Usage stack up _before_ it bootstraps the Console's job, through the same typed owner the development server uses (`runtime/src/platform/usage-stack.ts`). A stack that is not serving leaves the Console unbootstrapped, and the install says which service was missing rather than reporting the Console as broken.
- **A backend that has not come up yet is not a broken service:** the Control API and Usage verifiers exit with the temporary-failure status (`EX_TEMPFAIL`, 75) when a backend did not answer, and with a failure status when a backend answered with a stale contract or a rejected credential. The Console's launcher passes that status through, and the installer treats it as a job that is still coming up: it keeps waiting for readiness instead of declaring a crash loop on a service that was about to serve.
- **Convergence on an unresponsive Docker Engine:** Docker Desktop's API proxy aborts any Docker Engine call that misses its fixed 10-second deadline and reports it as `500 Internal Server Error`, which Compose prints as `dependency clickhouse failed to start: … check if the server supports the requested API version`. That message names an API version mismatch it did not find: the Engine simply did not answer in time, which happens when the host is loaded enough to starve the Docker VM. The same starved Engine also makes a health check fail to start inside the container, which Compose reports as `container openlit-clickhouse is unhealthy`. The runner retries `compose up -d` for those two failures alone — waiting for `docker info` to answer again and letting the stack settle between attempts — fails immediately on a Compose failure no retry can fix, and decides success on the stack's readiness (ClickHouse accepts an authenticated query, OpenLIT answers HTTP) rather than on Compose's exit code.
- **Docker Engine prerequisite and automatic macOS launch:** Docker Engine is required for the local OpenLIT and ClickHouse Usage telemetry stack. On macOS (`darwin`), if the Docker daemon is not running, `pnpm run dev` automatically launches Docker Desktop (`open -a Docker`) and polls boundedly (up to 120 seconds) for Docker Engine to become responsive. The installer's Console restart does the same. Because `open` hands its whole environment to the launched app, Docker Desktop is launched with only the login-session identity (`HOME`, `USER`, `LOGNAME`, launchd's default `PATH`), as Finder would launch it; the caller's pnpm/Node environment and AutoDev secrets made its Electron UI abort before the Engine came up. On other platforms, Docker Engine must be running beforehand; if it is unavailable, startup fails immediately with a clear prerequisite error before attempting to start services.
- **Service startup and bounded wait:** The canonical runner reconciles the ClickHouse and OpenLIT containers against the current pinned image and mounted configuration, starting or restarting only what is stale, then polls boundedly for both services to report readiness. If startup fails or times out, the command throws and halts so the Console is never spawned without required Usage telemetry.
- **Router lifecycle & automatic startup:** The Control API is served by the AutoDev Model Router (model listener on port 4100; private Control API listener on port 4101). `pnpm run dev` ensures the Model Router is materialized and active before starting the Console. If the router is inactive or ports 4100/4101 are closed, it materializes integration files and launches or restarts the service via launchd (`com.codex.model-router`) or the fallback runner, polling until readiness is confirmed. During installation, service restart also runs the authenticated Control API compatibility probes after HTTP readiness and before bootstrapping the Console; temporary network or server failures are retried, while rejected credentials or incompatible contracts stop the install promptly.
- **Control API contract & Evaluations validation:** Validates the authenticated `get-control-api-contract` compatibility revision and performs read-only probes for Providers v5, provider-model-discovery v2, the Playtesting capabilities and data-readiness operations, and Evaluations v1. The readiness operation uses a deliberately unregistered workspace, so a typed `workspace_not_found` refusal counts as current and only an unknown operation fails. Re-probes boundedly with retry delay so transient router spin-ups do not fail the start.
- **Console port conflict resolution:** Checks port 3300 (or `AUTODEV_CONSOLE_PORT`). On macOS, if the production `com.codex.autodev-console` LaunchAgent is running on port 3300, `pnpm run dev` automatically unloads the conflicting agent and waits for the port to clear before binding `127.0.0.1` explicitly.
- **Container persistence:** The Docker containers persist when the Console dev server exits. Stopping `pnpm run dev` (e.g. `Ctrl+C`) stops the Next.js process, but leaves the database and OpenLIT containers running for subsequent runs.

### Operator stack lifecycle

Operators can still manage the container stack manually using the canonical scripts:

```bash
bash scripts/openlit/up.sh
bash scripts/openlit/down.sh
```

### Console startup contract

Use `pnpm run dev` as the supported development entrypoint. Directly launching the Next.js workspace bypasses backend reconciliation and contract validation and is intentionally not exposed as a root script. The production Console launcher performs the same read-only Control API compatibility check and validates the OpenLIT Usage v7 response before it starts `next start`.

The normal `pnpm run install:autodev` release materializes the Console LaunchAgent, verifies that this Runtime owns the Console port, builds Next into a unique staging directory, leaves the active production artifact untouched on build failure, then reloads/verifies the managed Console after Runtime. `bash scripts/install.sh --materialize-only` deliberately skips both the production build and service restart for an active session. The installer owns the Console port: it stops a Console process this Runtime owns — a previous install's console, or a development server occupying the configured port — and takes the port for the managed Console, so a repeated install converges instead of failing. It never kills a listener it does not own and never publishes over a foreign listener's port; that listener has to be stopped, or the port changed with `AUTODEV_CONSOLE_PORT`.

`next dev` writes to `console/.next-dev`; `next build` (and the Runtime installer’s console-build step) writes the production build that `next start` and the Console LaunchAgent serve to `console/.next`. The split lives in `console/src/lib/build-output.ts` (applied by `console/next.config.ts`), so a build cannot delete the chunks a running dev server loads (the `Cannot find module './<n>.js'` crash from `_document.js`). The Console inherits the repository TypeScript settings. Next generates route and validator imports for the current output in the ignored `console/next-env.d.ts`. Staging builds leave the tracked TypeScript configuration unchanged, and the production publisher updates the generated imports when it promotes the build to `.next`. `pnpm --filter @simulatorlife/autodev-console typecheck` regenerates the references for `.next` before invoking TypeScript.

The Console defaults to port 3300 (`AUTODEV_CONSOLE_PORT` overrides it). Set
`AUTODEV_CONTROL_API_TOKEN` only in the Console server environment; the
Control API base defaults to `http://127.0.0.1:4101` and can be configured with
`AUTODEV_CONTROL_API_BASE_URL`. In the Runtime environment,
`AUTODEV_CONTROL_VIEWERS`, `AUTODEV_CONTROL_OPERATORS`, and
`AUTODEV_CONTROL_HOST_ADMINS` are comma-separated lists of exact
`X-AutoDev-Actor` IDs. Host-admin actors can invoke process-wide host
workflows, including operations that accept checkout or destination paths, so
include only trusted actors. Host-admin access does not grant operator rights.
When all three lists are empty, the private local fallback actor is an operator
but still has no host-admin access; setting any explicit list disables that
fallback. `pnpm run dev` validates the configured endpoint’s compatibility
revision, Providers, provider-model discovery, and Playtesting contracts before
starting Next.js. The production launcher runs the same Control API check and
verifies the OpenLIT Usage v7 contract before `next start`; neither startup
path starts with known-stale backend responses. A run-control Playtesting MCP uses a **separate, Playtesting-only**
`AUTODEV_PLAYTEST_CONTROL_API_TOKEN` provisioned in the Runtime and MCP process,
plus the trusted `AUTODEV_PLAYTEST_CONTROL_API_ACTOR` and the exact
`AUTODEV_PLAYTEST_CONTROL_API_ROLE` the operator configures (`validator`, `root`
or `operator`); the configured role must match the MCP role, and without one the
router does not export the credential. The `playtester` is never bound to it:
Runtime dispatches the player, which reaches only its own episode's tools. The
Runtime accepts that role-bound credential only on typed Playtesting
capability/run routes and rejects missing or role-escalated session context.
Playtest and Playwright exposure must follow the child's effective role and trusted Runtime-provided session context, not the root's inherited tool set. The XACPX/ACP delegation target resolves separate child grants through Supergateway. Do not enable either server at the root as a workaround for missing child tools; report a role-projection or gateway authorization defect.
For an isolated Browser Tester CLI run, use the `browser-tester` role through
`run-provider-agent.sh`; that path reasserts the exact Playwright tool and
environment allowlists. The `playtester` role's `playtest` server offers one
episode's tools and nothing else: it reads the episode capability Runtime wrote
to the private file named by `AUTODEV_PLAYTEST_EPISODE_CAPABILITY_FILE` and
forwards each call to the Control API route `/control/playtesting-episode/tools`,
which takes that capability and no other credential (see
[Z2 evidence](playtesting-target-state-implementation.md#z2-evidence)). It holds
no Playtesting service credential, and a launch without an open episode fails
closed. Console Play/Watch and Runtime-owned analysis remain the supported UI
lifecycle.

The read-only analyst MCP does not use the Control API run-control client: its
allowlisted packet/review operations read and write through the workspace-bound
Playtesting repository and artifact store, and the analyst receives no Control
API credentials. Console dispatch still uses the existing `run-provider-agent`
role path and Runtime-owned task lifecycle.
The dispatched role runs in a private empty directory and isolated Codex home
(not the game checkout or the user's normal Codex profile), copies only the
Codex configuration, the user-level agent baseline and the login link, and uses only the `playtest-analysis` skill and
that current read-only role, keeps the local-router credential, and removes
unrelated API/MCP credentials. Its `CODEX_PROJECT_ROOT` is explicitly pinned to
the same private empty directory so Code Mode follow-up requests can resolve a
project context without guessing or landing on the game checkout; the separate
`AUTODEV_PLAYTEST_WORKSPACE_ID` continues to scope evidence access. Only its trusted `playtest` MCP server is bound
to the source `CODEX_HOME`, because the workspace approval, evidence-packet
artifacts and OpenLIT credential it must read live there; the isolated home
receives no database secret.
It never receives a game-run capability or the general Control API token. Configure
`AUTODEV_CONTROL_API_BASE_URL` in the MCP process as a loopback URL, and set
`AUTODEV_CONTROL_API_LISTEN_HOST`/`AUTODEV_CONTROL_API_LISTEN_PORT` on Runtime
when enabling the private listener. Neither Playtesting credential is inherited
by the game adapter. To query Usage, set
`AUTODEV_OPENLIT_USAGE_TOKEN` in the Console server environment to the
separately generated value in `$CODEX_HOME/openlit-secrets.env`;
`AUTODEV_OPENLIT_USAGE_URL` defaults to `http://127.0.0.1:3000`. The custom PostgreSQL/pgvector memory store and `/memory` product surface have been removed. Mem0 integration is postponed; do not bootstrap a legacy memory connector or database. The external OpenLIT Memory portal is gone, so `AUTODEV_OPENLIT_UI_URL` no longer has a consumer — delete it from `$CODEX_HOME/.env` and do not reintroduce it. The Console launcher forwards only the two URL variables the server actually reads (`AUTODEV_CONTROL_API_BASE_URL`, `AUTODEV_OPENLIT_USAGE_URL`). Do not source or expose the full secret file to browser code.

If `/usage` reports `autodev_openlit_usage_unreachable`, check that OpenLIT is running and that `AUTODEV_OPENLIT_USAGE_URL` points to an address reachable from the Console server. The local default is port 3000; start the OpenLIT stack with `scripts/openlit/up.sh` when Docker is available. A successful HTTP response with an invalid Usage schema is reported separately as `autodev_openlit_usage_invalid_response`. Verify that OpenLIT serves the required AutoDev Usage v7 contract; if that live contract is valid, rebuild and restart the managed Console so its long-lived server process loads the matching bundle. Neither failure state renders metric panels or substitutes sample values.

The AutoDev summary response is `autodev-openlit-usage-v7`, including validated widget data, filter options, bounded recent-attempt data, and Git change metrics. After changing the Usage patch set (including compaction, Git metrics, and v7 Git commit time-series widgets), rebuild and restart the patched OpenLIT stack with `scripts/openlit/up.sh`; the Console deliberately rejects older response contracts instead of silently dropping data.

The two Console server-only tokens are seeded into the server environment by
exactly one writer: `scripts/openlit/bootstrap-secrets.sh`, which is the same
script that populates `$CODEX_HOME/openlit-secrets.env` and is invoked from
`scripts/openlit/up.sh`. It writes the canonical secret file outside the
repository and additionally materializes a mode-0600 `console/.env.local`
that Next.js auto-loads on every server-side request from the `pnpm`
Console workflow. That file carries only the two Console-required server
credentials plus their non-secret local base URL defaults; the OpenLIT
database password and the OTLP receiver token are deliberately not
included. The launchd-managed Console path does not depend on
`console/.env.local` — `scripts/run-autodev-console.sh` reads the canonical
secret file via an exact-key parser and exports only the two tokens
needed by the Next.js server.

### Running a live visual playtest

A playtest needs a **Playtesting grant** for the workspace and a game to play.
An operator approves the grant once, on the workspace's page under
**Playtesting grant**: how many episodes, how long each may run, how many
inputs it may send, how much evidence it may store, which inputs it may use
and whether it may play a game already served at a URL. The grant covers every
playtest of that workspace until it is revoked. Revoking it cancels queued and
running playtests and stops the next input. Approvals stored by earlier
releases under `$CODEX_HOME/workspaces` do not count as a grant and are not
read.

**Playtesting → Play** starts the run. Choose what to play, who plays it (a
first-time player, a player who read the README, or an exploratory stress
tester), what to focus on, and budgets, which can only be lowered from the
grant's. Runtime cannot build and start a game for a playtest yet, so
**Current commit** and **Working tree** are shown as unavailable (the macOS
game-session sandbox that will do it exists, but no episode uses it yet; see
[Z1 evidence](playtesting-target-state-implementation.md#z1-evidence)), and
the one playable source is
**Game at a URL**: start the game yourself, enter its address, and make sure
the grant permits it. The address must be HTTPS, or HTTP on this machine, and
the player stays on its exact origin. Only an operator can start one; agents and
MCP callers are refused. When a run cannot start, the dialog says why. Tool
call, model cost and launch attempt limits are recorded on the grant and the
run but nothing enforces them yet; the pages mark them.

**Sessions** lists what ran, and a session page carries the four recorded
dimensions side by side — the game outcome, the execution status, the replay
integrity and the evidence completeness — because a run that produced no
outcome is not a run that failed. It also names what was launched, the player
and the grant it ran under.

An episode ends when the player finishes, or when it has used the tool calls
or the time the run allows it; either limit ends it `budget-truncated` with
the reason `usage-budget`.

The session page's spectator shows what each step did: the frame the decision
was taken from, the action that was selected, and whether the action reached
the game. A refused action is recorded with the reason it was refused. When the
refusal says the page moved under the observation, the episode observes again
and decides with that refusal in its history, bounded by the run's budgets;
when the refusal is final — the action was not allowed, the game needs setup,
or the episode is out of budget — the episode ends with the termination reason
`action-refused`, which the badge reads as "Action refused" rather than as a
crash.

**Analyze this session** runs the analyst over the recorded frames. What it
records are hypotheses and observations, not defects: nothing the analyst
produces is reproduced or verified on its own, so the Findings view says so,
and a verified finding needs an independent reproduction, which no path
produces yet.

### Pull request delivery

By default, agents commit finished work to a workspace's base branch. To have
them open a reviewed GitHub pull request instead:

1. Register the checkout as a workspace whose id is its GitHub `owner/repository`
   and whose `localPath` is the checkout itself.
2. On the Console's Workspaces page, set the workspace's **Finished work** field
   to "Open a pull request" (`"delivery": "github-pr"` in the catalogue).
3. Give `AUTODEV_GITHUB_TOKEN` read and write access to the repository's contents
   and pull requests, and read access to its checks and commit statuses.
4. Make sure the repository runs checks on pull requests. Without any, nothing is
   ever merged.

The root then works on an `autodev/<name>` branch, a validator reviews the pull
request, and the root merges it once the review approves the exact commit, every
review comment is answered and the checks pass. Anyone who requests changes on
GitHub stops the merge. A pull request from a fork is never merged.

One GitHub account does all of this, and GitHub does not let an account approve
its own pull request. A repository that requires an approving review therefore
needs a person to approve or merge. The workflow the agents follow is
`.rulesync/skills/orchestration/references/pull-request-delivery.md`.

### GitHub Actions runtime facts

The Console GitHub page always shows the workflow definitions parsed from
`.github/workflows/`. Observed Actions state and recent runs come from the
read-only canonical operation `get-github-workflows`, which issues only `GET`
requests for the repository's Actions workflows and runs. That operation runs
inside the model router process: the `com.codex.model-router` LaunchAgent
starts `scripts/run-autodev-model-router.sh`. The launcher takes the ingress
and its initial worker from the same published release under `$CODEX_HOME` and
loads `$CODEX_HOME/.env`. Run the installer to recover a missing release. To
configure runtime facts, set
the following in that private file:

- `AUTODEV_GITHUB_REPOSITORY`: the `owner/repo` identifier. It must still
  resolve to an enabled workspace `id` in `config/workspaces.json` (`enabled: true`).
  An unknown or disabled workspace id shows as `invalid`.
- `AUTODEV_GITHUB_TOKEN`: a server-side, least-privilege token. This token is
  optional for public repositories because GitHub REST workflow and run GET
  endpoints are reachable anonymously, but authenticated requests are preferable
  for stable rate limits (avoiding GitHub's 60 req/hr unauthenticated limit).
  Private repositories still require this token, configured as a fine-grained
  personal access token scoped only to the bound repository, with read-only
  **Actions** permission (plus the read-only **Metadata** permission that GitHub
  always adds), and a short expiry. The `github` MCP server acts with this
  same token, so a host that enables the `github-worker` role must also grant
  it the repository permissions that role's GitHub tools use (contents, issues
  and pull requests); a token limited to Actions reads leaves those tools
  failing with GitHub's own permission errors.

When querying private repositories without a token, when requests return 403
Forbidden, or when unauthenticated or authenticated requests are rate-limited
(HTTP 403/429), runtime facts surface as `unavailable` with a redacted diagnostic
message. Invalid credentials (HTTP 401) surface as `invalid`. The page still
shows the workflow definitions in either case.

Keep `$CODEX_HOME/.env` at mode `0600`. Never commit the token, never put it
in `console/.env.local` or any `NEXT_PUBLIC_*` variable, and never pass it to
browser code. The Console launcher ignores `*TOKEN*` keys in
`$CODEX_HOME/.env`, and the adapter redacts the token (`[REDACTED]`) from error
messages. Restart the router with the normal installer when no active task
depends on it (`--materialize-only` does not restart services). The new values
apply only after the restart.

### Transitional OpenLIT projections

Current out-of-band OpenLIT projections:

```bash
pnpm --filter @simulatorlife/autodev-data openlit:sync-models
pnpm --filter @simulatorlife/autodev-data openlit:sync-workspaces
```

The Data-owned models adapter populates a transitional OpenLIT read model; it does not supersede canonical RuleSync/AutoDev configuration ownership. **Do not add new product consumers, mutation authority, or canonical state to these sync paths.** Delete each sync command/adapter after its retained feature is served directly through the unified Console/Data integration and no verified consumer still requires the OpenLIT projection. The remaining workspace bootstrap is only an internal singleton migration, not a per-workspace OpenLIT tenancy adapter, and should be removed when the retained OpenLIT internals no longer require that singleton compatibility row.

The models adapter keeps one row per model whose per-token price is known, at the list price on the provider's own price page (the pages are named beside the prices in `data/src/openlit/sync-model-catalogue.ts`). A model with no known price -- Copilot's `auto`, the web chats, GPT-OSS through Antigravity -- has no row, so its cost reads as unknown; a zero price would record its work as free. A changed price applies to attempts priced after the next sync and does not rewrite costs already recorded.

The agents adapter is gone. It wrote the OpenLIT's `openlit_agents_summary` and `openlit_agent_versions` tables, and the only thing that ever read those tables was the fork's `/api/agents` API — which had no page, no caller inside the fork, and no caller in AutoDev. The fork's own materializer cron, which would have been the second writer, was never registered: `restoreAgentsMaterializeCron` was called only by its own test. A projection whose only reader has no reader is a write to a table nobody looks at.

The models adapter reaches ClickHouse only through
`data/src/clickhouse/clickhouse-client.ts`, which owns the request: the URL,
the content type, the ceiling on how long the request may wait, and the error
it raises when ClickHouse says no. An adapter supplies the query and the rows
it computed; it must not assemble a URL, choose a content type, or format its
own read error.

The provider and model tables have a protocol of their own — they are read as
`FORMAT JSONEachRow` and written as `application/x-ndjson` with no trailing
newline — so the models adapter says which protocol it wants and the client
carries it out. That protocol used to be the adapter's excuse to build its
requests from scratch, which is how the one projection left in the package was
also the one request without a ceiling: an unresponsive ClickHouse hung the
catalog sync instead of failing with the reason. `data/src/openlit/clickhouse-config.ts`
owns credentials only, and the default endpoint now lives with the client.

The asynchronous GitHub issue metrics workflow remains a separate GitHub-development reporting surface (`.github/workflows/metrics-dashboard.yml`, issue #2). It is not a replacement observability backend for AutoDev runtime telemetry.
