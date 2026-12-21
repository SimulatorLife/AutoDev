# AutoDev

AutoDev is an autonomous development and AI agent orchestration platform for arbitrary local workspaces and GitHub repositories. It coordinates your existing AI coding CLIs and web clients behind one role-based policy boundary, an isolated MCP command surface, a local Model Router, an operator Console, and optional GitHub Actions automation.

## Who It Is For

- Individual developers and small engineering setups running AI agents across **multiple unrelated repositories and GitHub organizations** (personal repos, company/client orgs, public repos, private repos, and local-only scratchpads) from one installation.
- Engineers who want **strict workspace isolation, approved command profiles, credential safety, and OpenTelemetry visibility** without building multi-tenant SaaS infrastructure or editing AutoDev source code per repository.

## Core Capabilities

- **Provider & Client Integration**: Works with Claude Code, Codex CLI, Gemini CLI, Qwen, MiniMax Code (`mcode`), GitHub Copilot, Antigravity (`agy`), Claude Desktop, and ChatGPT web (`/goal` / external gateway).
- **Multi-Owner & Local Workspaces**: Register GitHub repositories from individual users and multiple organizations concurrently alongside local-only workspaces (`local/<slug>`), with explicit disambiguation when different owners share a short repository name.
- **Confined Commands MCP & Toolchain Profiles**: Executes only catalogued commands and each workspace's own declared scripts under macOS Seatbelt confinement using reusable language profiles (`pnpm-node`, `npm-node`, `python-uv`, `rust-cargo`, `go`, `autodev`, `none`)—keeping AutoDev's own `pnpm` toolchain separate from consumer projects.
- **Role-Scoped Delegation (`xacpx`)**: Coordinates explorer, worker, validator, and orchestrator roles under one declarative execution contract.
- **Operator Console & Observability**: Local dark-only web Console (`http://127.0.0.1:3000`) backed by the Control API, Model Router, OpenTelemetry, OpenLIT, and ClickHouse.
- **Optional GitHub Actions Automation**: Parameterized scheduler, prompt runner, PR workflow, multi-toolchain target validation, merge-conflict resolution, and status-gated auto-merge.

## Prerequisites & Supported Platforms

- **OS**: macOS (full local installation including LaunchAgents, Keychain secret lookup, and Seatbelt command confinement) or Linux (CLI, local Router/Console development, and GitHub Actions automation). Windows is not a supported AutoDev host; its CI job qualifies the Incur operation surfaces only, not production gateway ingress or named-pipe ACL behavior.
- **Tooling**:
    - `git`
    - Node.js version pinned in [`.node-version`](.node-version)
    - `pnpm` version declared in [`package.json`](package.json) (used to run AutoDev itself; consumer workspaces may use `npm`, `pnpm`, `uv`, `cargo`, `go`, or no build tool)
    - At least one supported AI CLI/provider login (for example `codex`, `claude`, `gemini`, `copilot`, or `mcode`)
    - Optional: Docker (only if running the local OpenLIT / ClickHouse telemetry stack), `gh` CLI and a fine-grained PAT (`GH_USER_TOKEN`) if enabling optional GitHub Actions automation.

## Quickstart (Local Installation to First Task)

Local-only operation requires no GitHub automation, no custom fork, and no cloud hosting.

### 1. Clone and Install AutoDev Toolchain

```bash
git clone https://github.com/SimulatorLife/AutoDev.git
cd AutoDev
pnpm install --frozen-lockfile
```

### 2. Review & Approve Commands Catalogue and Credentials

Before running the host installer for the first time, compute the digest of [`config/commands.json`](config/commands.json) so you explicitly approve the reviewed command profiles:

```bash
CATALOGUE_DIGEST="sha256:$(shasum -a 256 config/commands.json | awk '{print $1}')"
```

On macOS, store API keys only if you enable external providers that require them (for example `MINIMAX_API_KEY` or `CONTEXT7_API_KEY`):

```bash
printf '%s' "$CONTEXT7_API_KEY" | node runtime/src/platform/install-state.ts keychain set CONTEXT7_API_KEY
printf '%s' "$MINIMAX_API_KEY"  | node runtime/src/platform/install-state.ts keychain set MINIMAX_API_KEY
```

If you are running on Linux, inside an isolated environment, or want to install without Keychain enforcement while configuring credentials later, set `AUTODEV_DISABLE_KEYCHAIN=1`.

### 3. Install Runtime & Initialize Persistent Consumer Config

```bash
pnpm run install:autodev
```

Expected result:

- Materializes AutoDev runtime sources into `$AUTODEV_HOME` (default `~/.autodev`) and client MCP/hook projections into `$CODEX_HOME` (default `~/.codex`). The installed source inventory follows executable imports from package exports and explicit service/asset roots; new imported modules require no manual registration. Missing or out-of-scope dependencies fail preflight before installation state changes.
- Initializes empty persistent consumer files at `~/.autodev/config/consumer.json` and `~/.autodev/config/workspaces.json` without registering third-party repositories.
- Starts or reconciles the local Model Router and MCP Gateway (use `--materialize-only` if updating files without restarting running host services).

Verify installation health read-only at any time:

```bash
scripts/install.sh --check
```

### 4. Discover Workspaces

Scan the default development folders or configured/custom roots for local project candidates:

```bash
# Preview discovered GitHub and local-only repositories
pnpm autodev -- workspaces discover

# Return candidate details as JSON
pnpm autodev -- workspaces discover --json
```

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

1. Open any registered workspace directory in your configured AI coding client (`codex`, `claude`, `gemini`, or `mcode`)—AutoDev's installed hooks and MCP servers admit that directory, detect its command profile, and keep edits isolated to that workspace.
2. Start or open the operator Console:
    - Development UI + Router helpers: `pnpm run dev`
    - Or check the local Router directly: `pnpm autodev -- router status`
    - Open `http://127.0.0.1:3000` in your browser to inspect `/workspaces`, `/agents`, `/providers`, `/usage`, and `/github`.

### Model routing preferences

Authenticate the providers you intend to use, then open **Providers** in the Console. Runtime discovers available models and validates which ones can execute the requested role. Leave preferences on Auto for neutral eligible allocation, or select a provider priority, model and supported reasoning effort for the desired role. Disable providers or models and configure concurrency limits there; changes persist across restarts and upgrades. If nothing is eligible, AutoDev reports the reason rather than silently choosing a hardcoded fallback.

[`config/providers.jsonc`](config/providers.jsonc) is the self-documenting static provider integration registry, not a model selection file. Model releases, retirements and preference changes do not require editing it. See [provider routing](docs/provider-routing.md) for the policy and [local setup](docs/local-setup.md) for installation and credentials.

For full local startup, port layout, OpenLIT telemetry, and LaunchAgent supervision details, see [`docs/local-setup.md`](docs/local-setup.md).

## Single-Sourced Consumer Configuration Reference

Consumer settings live outside the AutoDev git checkout under `$AUTODEV_HOME/config/` (default `~/.autodev/config/`) so **distribution updates and reinstalls never overwrite your configuration**.

| Setting Domain                    | Authoritative Consumer File                                      | Purpose & Key Fields                                                                                                                                                                                                                                              | Shipped Default / GitHub Actions Override                                                                                                                           |
| --------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Consumer & Automation Preferences | `$AUTODEV_HOME/config/consumer.json` (`autodev-consumer-v1`)     | `github.automationRepository`, `github.defaultOwner`, `github.tokenSecretName`, `github.commitIdentity`, `discovery.roots`, `discovery.includeDefaultDirectories`, `openlit.organisationName`/`Slug`, `commandProfile`, `lsp.servers` (operator language servers) | Built-in safe defaults (`github.automationRepository: null`, `openlit.organisationName: "AutoDev"`, no extra language servers)                                     |
| Registered Workspaces             | `$AUTODEV_HOME/config/workspaces.json` (`autodev-workspaces-v1`) | `id` (`owner/repo` or `local/<slug>`), `baseBranch`, `enabled`, `agentRoles`, optional `kind` (`github` \| `local`), `localPath`, `commandProfile`, `validationProfile`, `visibility`                                                                             | `AUTODEV_WORKSPACES_JSON` Actions variable for hosted workflows; `config/workspaces.json` ships empty                                                               |
| Scheduler Weights & Managed Jobs  | `$AUTODEV_HOME/config/weights.json`                              | Agent weights/cadence, repository weights, prompt weights, `jobs` enablement                                                                                                                                                                                      | `AUTODEV_SCHEDULED_REPOSITORIES_JSON` Actions variable supplies hosted target weights; `.github/workflows/weights.json` owns shared agent/prompt/job policy            |
| CI Validation Profiles            | `$AUTODEV_HOME/config/validation-profiles.json`                  | Reusable `profiles` (`pnpm-monorepo`, `pnpm-node`, `pnpm-node-unit`, `pnpm-node-js`, `npm-node`, `python-uv`, `rust-cargo`, `go`, `none`) and per-repo `repositories` overrides                                                                                                                     | `.github/ci/validation-profiles.json`                                                                                                                               |
| Installed Commands Catalogue      | `$AUTODEV_HOME/config/commands.json`                             | Top-level universal `git_*` commands plus `profiles` overlays, installed from the checkout on every install                                                                                                                                                       | `config/commands.json`                                                                                                                                                |

### Resolution Precedence

1. Explicit runtime/test environment overrides (`AUTODEV_CONSUMER_CONFIG_FILE`, `AUTODEV_WORKSPACES_FILE`, `AUTODEV_WEIGHTS_FILE`, `AUTODEV_VALIDATION_PROFILES_FILE`, `AUTODEV_GITHUB_REPOSITORY`).
2. Persistent consumer configuration in `$AUTODEV_CONFIG_DIR` or `$AUTODEV_HOME/config/` (initialized on first install, preserved on upgrade). With `AUTODEV_HOME` unset, AutoDev uses `~/.autodev/config/` even when `CODEX_HOME` is set. A missing workspace catalog in an existing consumer directory blocks Playtesting until the catalog is restored.
3. Repository checkout fallback files (`config/workspaces.json`, `.github/workflows/weights.json`, `.github/ci/validation-profiles.json`) are used when no consumer override is present. In GitHub Actions, policy-host repository or organization variables `AUTODEV_WORKSPACES_JSON` and `AUTODEV_SCHEDULED_REPOSITORIES_JSON` override the shipped empty workspace and scheduled-target defaults for hosted workflows.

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

GitHub Actions automation is completely optional. When enabled, AutoDev cleanly separates four identities so you do **not** need to fork or edit reusable workflows for each repository:

1. **Distribution repository** (`vars.AUTODEV_DISTRIBUTION_REPOSITORY`, defaults to `github.repository`): hosts AutoDev runtime scripts, `.node-version`, and built-in `.rulesync/commands/*.md` prompts.
2. **Automation / policy repository** (`vars.AUTODEV_POLICY_REPOSITORY`, defaults to `github.repository`): hosts the scheduled workflow runs, shared agent/prompt/job policy in `.github/workflows/weights.json`, and reusable validation profiles in `.github/ci/validation-profiles.json`. Set its repository- or organization-scoped Actions variables `AUTODEV_WORKSPACES_JSON` and `AUTODEV_SCHEDULED_REPOSITORIES_JSON` for your authorized target repositories and their schedule weights; these deployment-specific IDs are not committed to AutoDev.
3. **Target repository** (`target_repository` input or scheduler selection): any registered GitHub `owner/name` repository your execution token is authorized to access, across personal accounts and organizations.
4. **Execution identity** (`secrets.GH_USER_TOKEN`, optional `vars.GH_USER_NAME` / `vars.GH_USER_EMAIL`): PAT used for target checkouts, commit attribution, PR comments, and status updates. Optional `vars.AUTODEV_RUNNER_LABEL` selects self-hosted or custom runner labels (default `ubuntu-latest`).

Bind the Control API and Console `/github` view to your automation repository by setting `github.automationRepository` in `$AUTODEV_HOME/config/consumer.json` (or `AUTODEV_GITHUB_REPOSITORY`) and exporting `AUTODEV_GITHUB_TOKEN`. Details live in [`docs/organization-routing.md`](docs/organization-routing.md), [`docs/github-mode.md`](docs/github-mode.md), and [`docs/private-target-validation.md`](docs/private-target-validation.md).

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
