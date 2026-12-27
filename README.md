# AutoDev

AutoDev is an autonomous development and AI agent orchestration platform for arbitrary local workspaces and GitHub repositories. It coordinates your existing AI coding CLIs and web clients behind one role-based policy boundary, an isolated MCP command surface, a local Model Router, an operator Console, and optional GitHub Actions automation.

## Who It Is For

- Individual developers and small engineering setups running AI agents across **multiple unrelated repositories and GitHub organizations** (personal repos, company/client orgs, public repos, private repos, and local-only scratchpads) from one installation.
- Engineers who want **strict workspace isolation, approved command profiles, credential safety, and OpenTelemetry visibility** without building multi-tenant SaaS infrastructure or editing AutoDev source code per repository.

## Core Capabilities

- **Provider & Client Integration**: Works with Claude Code, Codex CLI, Gemini CLI, MiniMax Code (`mcode`), GitHub Copilot, Antigravity (`agy`), Claude Desktop, and ChatGPT web (`/goal` / external gateway). [`config/providers.jsonc`](config/providers.jsonc) is the registry of these local provider integrations; see [provider routing](docs/provider-routing.md) for the routing policy. Qwen is not a local provider — it runs as a hosted GitHub Actions agent (`.github/workflows/qwen-invoke.yml`).
- **Multi-Owner & Local Workspaces**: Register GitHub repositories from individual users and multiple organizations concurrently alongside local-only workspaces (`local/<slug>`), with explicit disambiguation when different owners share a short repository name.
- **Confined Commands MCP & Toolchain Profiles**: Executes only catalogued commands and each workspace's own declared scripts under macOS Seatbelt confinement using reusable language profiles (`pnpm-node`, `npm-node`, `python-uv`, `rust-cargo`, `go`, `autodev`, `none`)—keeping AutoDev's own `pnpm` toolchain separate from consumer projects.
- **Role-Scoped Delegation (`xacpx`)**: Coordinates explorer, worker, validator, and orchestrator roles under one declarative execution contract.
- **Operator Console & Observability**: Local dark-only web Console (`http://127.0.0.1:3300`, override with `AUTODEV_CONSOLE_PORT`) backed by the Control API, Model Router, OpenTelemetry, OpenLIT, and ClickHouse. OpenLIT Usage is a separate stack on `http://127.0.0.1:3000`.
- **Optional GitHub Actions Automation**: Parameterized scheduler, prompt runner, PR workflow, multi-toolchain target validation, merge-conflict resolution, and status-gated auto-merge.

## Prerequisites & Supported Platforms

- **OS**: macOS (managed local installation including launchd services, Keychain secret lookup, and Seatbelt command confinement) or Linux (CLI, local Router/Console development, and GitHub Actions automation). Managed service activation is macOS-only because it installs launchd services; the Quickstart below follows the macOS path. Windows is not a supported AutoDev host; its CI job qualifies the Incur operation surfaces only, not production gateway ingress or named-pipe ACL behavior. See [`docs/local-setup.md`](docs/local-setup.md) for the per-platform details.
- **Tooling**:
    - `git`
    - Node.js version pinned in [`.node-version`](.node-version)
    - `pnpm` version declared in [`package.json`](package.json) (used to run AutoDev itself; consumer workspaces may use `npm`, `pnpm`, `uv`, `cargo`, `go`, or no build tool)
    - At least one supported AI CLI/provider login (for example `codex`, `claude`, `gemini`, `copilot`, or `mcode`)
    - Optional: Docker (only if running the local OpenLIT / ClickHouse telemetry stack), `gh` CLI and a fine-grained PAT (`GH_USER_TOKEN`) if enabling optional GitHub Actions automation.

## Quickstart (Local Installation to First Task)

Local-only operation requires no GitHub automation, no custom fork, and no cloud hosting.

The steps below are the macOS managed installation: the installer materializes the runtime and activates the Router, MCP Gateway, and Console as launchd services. Linux hosts are supported for CLI and local Router/Console development, but not for managed service activation, which requires macOS launchd — follow [`docs/local-setup.md`](docs/local-setup.md) for the Linux path.

### 1. Clone and Install AutoDev Toolchain

```bash
git clone https://github.com/SimulatorLife/AutoDev.git
cd AutoDev
pnpm install --frozen-lockfile
```

### 2. Review the Commands Catalogue and Configure Credentials

Review [`config/commands.json`](config/commands.json) before installing. It is the catalogue source; each install copies its current contents to `$AUTODEV_HOME/config/commands.json` and `$CODEX_HOME/config/commands.json`.

On macOS, store API keys only if you enable external providers that require them (for example `MINIMAX_API_KEY` or `CONTEXT7_API_KEY`):

```bash
printf '%s' "$CONTEXT7_API_KEY" | node runtime/src/platform/install-state.ts keychain set CONTEXT7_API_KEY
printf '%s' "$MINIMAX_API_KEY"  | node runtime/src/platform/install-state.ts keychain set MINIMAX_API_KEY
```

Keychain storage is a macOS facility. On Linux, or inside an isolated environment, set `AUTODEV_DISABLE_KEYCHAIN=1` and supply secrets through the environment instead.

### 3. Install Runtime & Initialize Persistent Consumer Config

```bash
pnpm run install:autodev
```

Expected result:

- Materializes the AutoDev runtime sources into `$AUTODEV_HOME` (default `~/.autodev`) and the client MCP/hook projections into `$CODEX_HOME` (default `~/.codex`).
- Initializes empty consumer and workspace files under `$AUTODEV_HOME/config/` (default `~/.autodev/config/`); no third-party repository is registered.
- Reconciles the MCP Gateway and restarts the managed Model Router and Console, plus the OpenCLI proxy when configured. `--materialize-only` updates files without activating or restarting services.

Verify installation health read-only at any time:

```bash
scripts/install.sh --check
```

### 4. Discover Workspaces

By default, `workspaces discover` scans your configured `discovery.roots` plus the default development directories (when `discovery.includeDefaultDirectories` is enabled):

```bash
# Preview discovered GitHub and local-only repositories
pnpm autodev -- workspaces discover

# Scan specific roots for one run only (replaces configured and default roots; not persisted)
pnpm autodev -- workspaces discover --root ~/Work/repos --root ~/Sandbox

# Return candidate details as JSON
pnpm autodev -- workspaces discover --json
```

Explicit `--root` values replace configured and default roots for that invocation only and are not persisted. To add a persistent discovery root, pass its directory to `pnpm autodev -- config set discovery.addRoot "$HOME/Work/repos"`.

Discovery is read-only. To change the persistent workspace catalog, read its current revision with `pnpm autodev -- operations list-workspace-catalog`, then use the canonical `upsert-workspace-catalog-entry`, `update-workspace-catalog-entry`, or `remove-workspace-catalog-entry` operation. Incur provides the operation input help, including the required revision.

A catalog entry is one canonical value, so the upsert writes it as one JSON document:

```bash
# Register or replace one workspace under the revision the catalog publishes
pnpm autodev -- operations upsert-workspace-catalog-entry \
  --entry '{"id":"owner/repo","baseBranch":"main"}' \
  --expected-revision "<revision>" --json
```

`--expected-revision` takes the revision `list-workspace-catalog` publishes; `null` declares that no catalog exists yet. Every operation that takes a nested value takes its JSON document, so the command line, the MCP tools and the Control API spell the same value the same way.

Validate your consumer and workspace configuration:

```bash
pnpm autodev -- config validate
pnpm autodev -- operations list-workspace-catalog
```

### 5. Run Your First Local Task and Open the Console

1. Open a workspace directory in your configured AI coding client (`codex`, `claude`, `gemini`, or `mcode`)—AutoDev's installed hooks and MCP servers admit eligible selected directories, detect a generic toolchain profile, and keep edits isolated to that workspace. Special profiles require trusted host configuration; project-scoped command or GitHub push authority requires an exact host-registered checkout. Linked worktrees and remote identities inform telemetry, not privilege.
2. Start or open the operator Console:
    - Development UI + Router helpers: `pnpm run dev`
    - Ensure the managed Router is running: `pnpm autodev -- router ensure`
    - Read the Router's raw status: `curl http://127.0.0.1:4100/status`
    - Open the Console at `http://127.0.0.1:3300` (or your `AUTODEV_CONSOLE_PORT`) to inspect `/workspaces`, `/agents`, `/providers`, `/usage`, and `/github`. The `/usage` panels read the separate OpenLIT Usage stack on `http://127.0.0.1:3000`.

### Model routing preferences

Authenticate the providers you intend to use, then open **Providers** in the Console. Runtime discovers available models and validates which ones can execute the requested role. Leave preferences on Auto for neutral eligible allocation, or select a provider priority, model and supported reasoning effort for the desired role. Disable providers or models and configure concurrency limits there; changes persist across restarts and upgrades. If nothing is eligible, AutoDev reports the reason rather than silently choosing a hardcoded fallback.

[`config/providers.jsonc`](config/providers.jsonc) is the self-documenting static provider integration registry, not a model selection file. Model releases, retirements and preference changes do not require editing it. See [provider routing](docs/provider-routing.md) for the policy and [local setup](docs/local-setup.md) for installation and credentials.

For full local startup, port layout, OpenLIT telemetry, and LaunchAgent supervision details, see [`docs/local-setup.md`](docs/local-setup.md).

## Single-Sourced Consumer Configuration Reference

Consumer settings live outside the AutoDev git checkout under `$AUTODEV_HOME/config/` (default `~/.autodev/config/`) so **distribution updates and reinstalls never overwrite your configuration**.

| Setting Domain                    | Authoritative Consumer File                                      | Purpose & Key Fields                                                                                                                                                                                                                                              | Shipped Default / GitHub Actions Override                                                                                                                           |
| --------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Consumer & Automation Preferences | `$AUTODEV_HOME/config/consumer.json` (`autodev-consumer-v1`)     | `github.automationRepository`, `github.defaultOwner`, `github.tokenSecretName`, `github.commitIdentity`, `discovery.roots`, `discovery.includeDefaultDirectories`, `openlit.organisationName`/`Slug`, `commandProfile`, `lsp.servers` (operator language servers) | Built-in safe defaults (`github.automationRepository: null`, `openlit.organisationName: "AutoDev"`, no extra language servers)                                     |
| Workspaces & Scheduler Targets    | `$AUTODEV_HOME/config/workspaces.json` plus `weights.json`      | Workspace identity, branch, enablement, role/profile scope; local scheduler weights and shared agent/prompt/job policy                                                                                                                                             | One `AUTODEV_WORKSPACES_JSON` Actions variable contains hosted `workspaces` plus optional `scheduledRepositories`; shipped workspace catalog is empty               |
| CI Validation Profiles            | `$AUTODEV_HOME/config/validation-profiles.json`                  | Reusable `profiles` (`pnpm-monorepo`, `pnpm-node`, `pnpm-node-unit`, `pnpm-node-js`, `npm-node`, `python-uv`, `rust-cargo`, `go`, `none`) and per-repo `repositories` overrides                                                                                                                     | `.github/ci/validation-profiles.json`                                                                                                                               |
| Installed Commands Catalogue      | `$AUTODEV_HOME/config/commands.json`                             | Top-level universal `git_*` commands plus `delete_file`/`delete_directory` file operations, with `profiles` overlays, installed from the checkout on every install                                                                                             | `config/commands.json`                                                                                                                                                |

### Resolution Precedence

1. Explicit runtime/test environment overrides (`AUTODEV_CONSUMER_CONFIG_FILE`, `AUTODEV_WORKSPACES_FILE`, `AUTODEV_WEIGHTS_FILE`, `AUTODEV_VALIDATION_PROFILES_FILE`, `AUTODEV_GITHUB_REPOSITORY`).
2. Persistent consumer configuration in `$AUTODEV_CONFIG_DIR` or `$AUTODEV_HOME/config/` (initialized on first install, preserved on upgrade). With `AUTODEV_HOME` unset, AutoDev uses `~/.autodev/config/` even when `CODEX_HOME` is set. A missing workspace catalog in an existing consumer directory blocks Playtesting until the catalog is restored.
3. Repository checkout fallback files (`config/workspaces.json`, `.github/workflows/weights.json`, `.github/ci/validation-profiles.json`) are used when no consumer override is present. In GitHub Actions, the policy host's `AUTODEV_WORKSPACES_JSON` repository or organization variable supplies both the complete workspace catalog and optional scheduled-target weights for hosted workflows.

### Managing Consumer Configuration via CLI

```bash
# View resolved config paths and active non-secret values
pnpm autodev -- config show

# Configure optional GitHub automation hosting and discovery roots
pnpm autodev -- config set github.automationRepository acme-org/autodev-ops
pnpm autodev -- config set discovery.addRoot ~/Work/repos
pnpm autodev -- config set openlit.organisationName "Acme Engineering"
pnpm autodev -- config set openlit.organisationSlug acme-engineering

# Import a complete portable bundle (consumer settings + workspaces + optional weights/profiles)
pnpm autodev -- config import --file config/examples/consumer-bundle.example.json

# Read the canonical catalog and its current revision before a workspace write
pnpm autodev -- operations list-workspace-catalog
```

Create or replace, update, and remove workspace entries with the canonical catalog operations; each mutation requires the current revision returned by `list-workspace-catalog`.

See [`config/examples/consumer-bundle.example.json`](config/examples/consumer-bundle.example.json) for a multi-owner example containing personal, organization-private, and local-only workspaces.

## Optional GitHub Automation Setup

GitHub Actions automation is optional. AutoDev's checked-in defaults contain no consumer repository IDs; each policy host supplies its own workspace catalog at workflow runtime.

The workflow setup distinguishes four identities:

1. **Distribution repository** (`vars.AUTODEV_DISTRIBUTION_REPOSITORY`, default `github.repository`): provides AutoDev runtime scripts, `.node-version`, and built-in prompts.
2. **Automation / policy repository** (`vars.AUTODEV_POLICY_REPOSITORY`, default `github.repository`): hosts the scheduled workflows and shared agent, prompt, and job policy.
3. **Target repositories**: the GitHub `owner/name` workspaces declared by the policy host.
4. **Execution identity** (`secrets.GH_USER_TOKEN`): authorized to access each target. Optional `vars.GH_USER_NAME`, `vars.GH_USER_EMAIL`, and `vars.AUTODEV_RUNNER_LABEL` configure commit identity and runner selection.

### Configure the policy host

1. Open the repository that hosts the workflows (the policy host) and create the Actions variable `AUTODEV_WORKSPACES_JSON` under **Settings → Secrets and variables → Actions → Variables**. It holds one complete `autodev-workspaces-v1` JSON document with the `workspaces` array and the optional `scheduledRepositories` weights array. Use each target's real default branch and an available validation profile; every scheduled repository must appear in `workspaces`, and an empty `scheduledRepositories` array schedules nothing. When several policy repositories share one catalog, use an **organization Actions variable** instead and restrict its repository access to those policy repositories.
2. Add `GH_USER_TOKEN` separately under **Settings → Secrets and variables → Actions → Secrets**. The token must be authorized for each target repository the workflows will access.
3. Keep target auto-merge disabled unless you want it: set the separate Actions variable `AUTODEV_TARGET_AUTOMERGE_ENABLED` to `true` on a policy host that should auto-merge eligible PRs after all required checks pass.

Actions variables hold configuration, not credentials. Do not commit consumer repository IDs to AutoDev. See [GitHub repository and scheduler routing](docs/organization-routing.md) for the exact schema, permissions, and workflow behavior.

Bind the Control API and Console `/github` view to the automation repository by setting `github.automationRepository` in `$AUTODEV_HOME/config/consumer.json` (or `AUTODEV_GITHUB_REPOSITORY`) and exporting `AUTODEV_GITHUB_TOKEN`. The local GitHub MCP server and its `AUTODEV_GITHUB_TOKEN` setup are documented in [`docs/local-setup.md`](docs/local-setup.md); the delivery policy surfaces live in [`docs/github-mode.md`](docs/github-mode.md) and [`docs/private-target-validation.md`](docs/private-target-validation.md).

## Upgrades & Migration

- **Upgrading AutoDev**:
    1. Pull updated AutoDev sources (`git pull`) and sync dependencies (`pnpm install --frozen-lockfile`).
    2. Re-run `pnpm run install:autodev`; it installs the current [`config/commands.json`](config/commands.json).
    3. Your `~/.autodev/config/consumer.json`, `workspaces.json`, `weights.json`, and `validation-profiles.json` are **never overwritten** on upgrade.
    4. Legacy `$CODEX_HOME/mcp-gateway/external-workspace-roots.json` entries are automatically consolidated into `consumer.json` (`discovery.roots`) during materialization.

## Troubleshooting

- **Install stops on missing macOS Keychain secret**: Store the reported key with `node runtime/src/platform/install-state.ts keychain set <SECRET_NAME>`, or set `AUTODEV_DISABLE_KEYCHAIN=1` when using environment/local-only configuration.
- **`Workspace selection is ambiguous` for short project name**: Two registered/discovered repos under different owners share the same directory name (for example `alice/app` and `acme-org/app`). Pass the full `owner/name` identifier or exact directory path.
- **Drift or service mismatch**: Run `scripts/install.sh --check` and `pnpm autodev -- config validate` to diagnose stale projections, a drifted command catalogue, or malformed JSON/config files without mutating host state.

---

## Maintainer & Contributor Documentation

AutoDev is structured as a flat four-workspace pnpm TypeScript monorepo:

- `core/`: Browser-safe contracts, Zod Control API schemas, workspace/consumer types (`@simulatorlife/autodev-core`)
- `data/`: Persistent file/config repositories, SQLite/ClickHouse/OpenLIT clients, RuleSync parsers (`@simulatorlife/autodev-data`)
- `runtime/`: CLI, Model Router, MCP gateway, seatbelted Commands MCP, Control API server, installer (`@simulatorlife/autodev-runtime`)
- `console/`: Next.js dark-only operator Console (`@simulatorlife/autodev-console`)

Before opening maintainer PRs, run the full validation checks:

```bash
pnpm run format:check
pnpm run lint:ci
pnpm run typecheck
pnpm run knip
pnpm run validate:weights
pnpm run validate:actionlint
pnpm run validate:shell
pnpm run validate:inventory
pnpm test
pnpm run test:host
```

Workflow and shell validation use the root's lockfile-managed native linter packages, including embedded workflow shell checks; no global linter installation is required. After dependency installation the checks run offline. See the [workspace-owned validation tools contract](docs/autodev-console-target-state.md#workspace-owned-validation-tools).

Console browser acceptance uses its owning workspace: `pnpm --filter @simulatorlife/autodev-console run test:playtesting:browser` provisions the pinned Chromium revision and runs the same `test:acceptance` script as CI.

Additional architecture and operational documentation:

- [`docs/README.md`](docs/README.md) — Documentation index and writing rules
- [`docs/releases.md`](docs/releases.md) — Automated versioning and GitHub release process
- [`docs/autodev-console-target-state.md`](docs/autodev-console-target-state.md) — Canonical product, configuration, architecture, and security target state
- [`docs/autodev-console-migration.md`](docs/autodev-console-migration.md) — Implementation status and qualification evidence
- [`docs/local-setup.md`](docs/local-setup.md) — Host services, ports, environment variables, and OpenLIT telemetry setup
- [`docs/provider-routing.md`](docs/provider-routing.md) — Router routing policy, cooldowns, and concurrency
- [`.rulesync/skills/resolve-merge-conflicts/SKILL.md`](.rulesync/skills/resolve-merge-conflicts/SKILL.md) — Canonical merge-conflict procedure
