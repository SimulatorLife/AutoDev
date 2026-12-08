# AutoDev

AutoDev is a development and agent orchestration platform that connects existing AI coding agents and model providers to shared tools, role-based delegation, workspace policy and a local control and observability Console. It supports local development and GitHub-based automated pull request workflows.

The [target state](docs/autodev-console-target-state.md#organization-and-repository-independence) is an independently installable platform for any GitHub user or organization, including multiple owners in one installation. The current checkout still contains SimulatorLife deployment configuration; independent-consumer onboarding and portability qualification are [pending](docs/autodev-console-migration.md#consumer-independence-and-public-onboarding--pending).

## Getting started

For the currently supported local installation, follow [local setup](docs/local-setup.md). AutoDev uses standalone pnpm and a pnpm-managed Node runtime (versions pinned in `package.json` and `.node-version`). From the AutoDev checkout, after installing standalone pnpm:

```bash
pnpm runtime set node "$(cat .node-version)" -g
pnpm install --frozen-lockfile
pnpm run install:autodev
pnpm run install:autodev --check
```

Authenticate the providers you intend to use and follow the runbook for client integration, the Console and optional ChatGPT tunnel. Local workspace operation does not require scheduled GitHub automation. Do not enable GitHub jobs until their target repositories, credentials and validation profiles are configured and verified.

### Where to configure the current installation

| Concern                                                | Current source                                                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Workspace registration, enablement and branch          | `config/workspaces.json`                                                                                              |
| Scheduler repository weights, prompts and agent policy | `.github/workflows/weights.json`                                                                                      |
| Central CI validation profiles                         | `.github/ci/validation-profiles.json`                                                                                 |
| Runtime/provider settings                              | `config/config.autodev.toml` and the [user configuration runbook](docs/local-setup.md#user-configuration-composition) |
| Agent instructions, skills, hooks and MCPs             | Canonical `.rulesync/` sources                                                                                        |
| Credentials                                            | Local credential configuration or GitHub Secrets; see the runbook                                                     |

These are current configuration locations, not the final consumer configuration layout. The [public onboarding target](docs/autodev-console-target-state.md#readme-and-end-user-onboarding) requires a verified first-task walkthrough and a single-sourced consumer configuration mechanism that survives upgrades.

## Optional GitHub automation: how it works

1. `.github/workflows/_scheduler.yml` reads `weights.json` on its 15-minute schedule.
2. It selects a generic prompt, eligible agent, and target repository using the configured weights.
3. `run-prompt.yml` reads either an AutoDev generic prompt from `.rulesync/commands/*.md` or the target repository's `.agents/prompts/*.md`, then `_agent-open-pr-and-ping.yml` creates the target PR with `GH_USER_TOKEN`.
4. Provider workflows call `agent-invoke.yml`, which continues working against the target repository and pushes through the PAT.

## Configuration required for GitHub automation

Configure these secrets and variables on the repository hosting the automation workflows. The current deployment uses AutoDev itself:

- `GH_USER_TOKEN`: PAT with write access to every configured target repository and permission to dispatch AutoDev workflows.
- Provider credentials used by the provider workflows (`CLAUDE_CODE_OAUTH_TOKEN`, `GEMINI_API_KEY`, `MINIMAX_API_KEY`, and any provider-specific values you enable).
- `GH_USER_NAME` and `GH_USER_EMAIL` variables for commit identity.

Keep tokens in GitHub Secrets or the local credential store. Never commit them to this repository.

## Repository guidance

`.rulesync/rules/overview.md` is the canonical source for this workspace's agent
instructions; RuleSync generates the root `AGENTS.md` projection from it. Codex,
Antigravity, and Copilot (cloud agent, code review, CLI, and VS Code chat) read
that projection natively. `CLAUDE.md` is a symlink to it for Claude Code,
and there is no `.github/copilot-instructions.md` copy, so Copilot Chat on
github.com does not receive these instructions. The local `~/.codex/AGENTS.md`
path should remain a symlink to this file so local and repository guidance stay
in sync.

## Local validation toolchain

AutoDev is managed exclusively with standalone pnpm, pinned by
`packageManager` in `package.json`. pnpm also manages Node.js. The project
pins Node in `.node-version` (which pnpm's Node shim honors) and defines the
supported runtime range in `engines.node`. The shared Node type dependency
is declared in the pnpm workspace catalog.
Bootstrap pnpm itself using its standalone installer, then run
`pnpm runtime set node "$(cat .node-version)" -g` from the repository root.
npm, npx, NVM, and Corepack are not installation prerequisites. Use
`pnpm install --frozen-lockfile` before running the checks. The typed command
boundary is available as `pnpm autodev -- <command>` (or
`node runtime/src/cli/autodev.ts <command>`); native TypeScript is executed directly by
Node and checked with `pnpm run typecheck`. The root TypeScript project excludes
Console-owned sources: the Console workspace typechecks them with Next.js route
type generation and its bundler resolver. The root project types Node code
against `lib: ["ESNext"]` with no DOM library, so a browser-only global such
as `name`, `window` or `document` in Node code fails typecheck. Code that runs
inside a browser page (the visual playtest driver's `page.evaluate` callbacks
in `runtime/src/playtesting/visual-browser-page.ts`) is its own DOM-typed
project, `runtime/tsconfig.browser.json`; the root and Runtime projects
reference it and see only its emitted declarations, so `typecheck` builds it
first. The generated `runtime/dist/browser-types/` directory is ignored by Git
and removed by `pnpm run clean`; its source remains tracked. The aggregate
command still checks all workspaces. The current target-aware runner requires pnpm for JavaScript target repositories
and refuses a target without a `pnpm@<version>` package-manager declaration
instead of falling back to npm. Run `pnpm autodev -- --help` to list the typed CLI commands;
the help output uses this canonical pnpm invocation. Existing native role MCP entries must use a complete transport shape. The [mandatory shared MCP gateway](docs/autodev-console-target-state.md#mandatory-shared-mcp-gateway) target replaces provider-direct backend launches with gateway endpoints for every provider; see
[`docs/local-setup.md`](docs/local-setup.md) for the role and installer contract.

## Configure target repositories

Register the target in `config/workspaces.json`, then add one `repositories` record in `.github/workflows/weights.json` referencing its canonical `owner/name` ID. Configure the applicable validation profile before enabling automation. A non-positive weight disables a repository without invalidating the configuration. The scheduler combines repository, generic-prompt, and agent weights, so repository weights directly control the share of scheduled PRs.

A zero agent weight is an intentional disable switch. Set a positive weight for at least one configured provider before enabling the scheduler.

Run the focused policy, workflow, shell, and local setup checks locally with:

```bash
pnpm install --frozen-lockfile
pnpm run format:check        # Prettier; `pnpm run format` rewrites
pnpm run lint                # ESLint; `pnpm run lint:fix` applies safe fixes
pnpm run typecheck
pnpm run knip                # unused files, dependencies, and exports
pnpm test                    # skips `[host] ` tests, so it also passes confined
pnpm run test:host           # only the `[host] ` tests: run unconfined
pnpm run validate:inventory  # migration gate; fails while legacy files remain
pnpm run validate:actionlint
pnpm run validate:shell
```

The GitHub Actions validation job installs pinned actionlint and the runner's
ShellCheck package, then runs both checks as mandatory gates. actionlint also
passes embedded workflow shell through ShellCheck; the repository config ignores
only the existing SC2016 and SC2129 style-only findings in workflow snippets.
Install `actionlint` and `shellcheck` locally before running those commands.

AutoDev's own formatting and lint follow the shared development configuration
(`.prettierrc`, `eslint.config.js`), adapted to a Node-only codebase. Both are
CI gates at zero warnings. The ESLint config also encodes AutoDev's module
layers (`eslint-plugin-boundaries`): `shared` at the bottom; `agents`,
`telemetry`, `config`, and `mcp` over it; the router and the provider bridges
side by side, neither importing the other; `platform` over `config`; and the
CLI and hooks on top. Process output goes through `@simulatorlife/autodev-runtime/shared/output`
(`writeLine` for command output on stdout, `writeErrorLine` for logs on
stderr); `console` is a lint error everywhere else. Do not relax a rule to make
a change pass: fix the code, or add a narrowly scoped disable with a
`-- reason`.

The CLI and service manager use
`@simulatorlife/autodev-runtime/router/ingress-client` for ingress status
and generation lifecycle calls. Playtest statistical analysis is exposed at
`@simulatorlife/autodev-runtime/playtesting/statistics`.

Dead-code detection uses [Knip](https://knip.dev) (`knip.jsonc`). `pnpm run knip`
checks the whole repository; `pnpm run knip:production` ignores tests, so it
also reports source that only tests still reach. Knip follows imports, so any
file started by a path string (a hook in `.rulesync/hooks.jsonc`, a server the
runtime spawns, a script a shell launcher runs) must be listed as an `entry`,
and a package installed only for its executable as an `ignoreDependencies`
item, or Knip reports it as unused. Knip is not yet a CI gate.

AutoDev owns reusable automation and local AI/provider setup. Consumer repositories own product-specific tooling, build and validation tasks and domain conventions; these are not duplicated in the platform. RacingGame is one example consumer.

See [`docs/README.md`](docs/README.md) for the documentation map and [`docs/autodev-console-target-state.md`](docs/autodev-console-target-state.md) for the canonical product/configuration/observability target. Operational references include [`docs/organization-routing.md`](docs/organization-routing.md), [`docs/private-target-validation.md`](docs/private-target-validation.md), [`docs/provider-routing.md`](docs/provider-routing.md), [`docs/local-setup.md`](docs/local-setup.md), and the canonical `resolve-merge-conflicts` skill under `.rulesync/skills/` for merge-conflict procedure. The historical distribution-repository metrics report is [issue #2](https://github.com/SimulatorLife/AutoDev/issues/2); it is not an end-user configuration requirement.

## Adding Versioned Skills to Rulesync

```shell
GITHUB_TOKEN="$(gh auth token)" \
  pnpm exec rulesync add vercel-labs/agent-skills --skills react-best-practices

pnpm exec rulesync generate
```

## Launching Chrome without OpenCLI Debug Banner
```shell
open -a "Google Chrome" --args --silent-debugger-extension-api
```