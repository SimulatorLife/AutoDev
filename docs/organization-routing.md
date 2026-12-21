# GitHub repository and scheduler routing

The [canonical GitHub target](autodev-console-target-state.md#github) governs this runbook. GitHub automation distinguishes the distribution repository (`AUTODEV_DISTRIBUTION_REPOSITORY`), consumer-selected workflow/policy host (`AUTODEV_POLICY_REPOSITORY` / `github.repository`), target repository (`target_repository`), execution runner (`AUTODEV_RUNNER_LABEL`, default `ubuntu-latest`), and authorized execution identity (`GH_USER_TOKEN`). Local installations read persistent `workspaces.json` and `weights.json` from `$AUTODEV_HOME/config/`, falling back to checkout paths during GitHub Actions runs. The checkout ships with an empty workspace catalog and an empty `repositories` list in `weights.json`; configure matching entries in `$AUTODEV_HOME/config/` for local installs, or in the policy checkout for GitHub Actions.

## `.github/workflows/weights.json`

The policy file has four routing concerns:

- `agents`: scheduled agent eligibility, cadence, and weight.
- `agentPools.followUps`: weighted fallback routing for PR follow-up work.
- `prompts`: scheduled generic prompt weights and task metadata.
- `repositories`: canonical workspace IDs (`workspaceId`, in `owner/name` form) and their scheduled-PR weights.

Repository weights must reference unique workspace IDs registered in `config/workspaces.json`. Repository weights, like prompt and agent weights, are finite numbers; values less than or equal to zero disable selection. An omitted repository weight is unconfigured and has an effective weight of zero. Disabled workspaces and agents outside a workspace's declared role scope are not eligible. The scheduler rejects malformed names, duplicate records, invalid categories, invalid complexity, and non-finite weights before dispatching anything.

A scheduled candidate has effective weight:

```text
repository.weight × prompt.weight × agent.weight
```

Agent cadence and category/complexity eligibility are applied before the weighted cycle is built. Scheduled prompts are repository-agnostic and live in AutoDev; repository-specific prompts are selected through `run-prompt.yml` by choosing their owning repository. Selection is deterministic for a given scheduler run number, which makes routing auditable and testable. The cron in `.github/workflows/_scheduler.yml` defines a shared scheduling tick, not a separate schedule for each repository. Agent cadence is measured in scheduler run-number ticks. Repository weights are relative selection inputs, not guaranteed execution intervals; eligibility also depends on prompt and agent policy. The [GitHub Console target contract](autodev-console-target-state.md#github) defines the read-only projection of these facts and the separate operator enablement controls.

## PAT boundary

The workflow repository is the policy/control plane, not the code being changed. Every target-aware workflow receives `target_repository`, validates that the PAT can push there, and checks out that repository with the PAT. The scheduler itself dispatches workflow runs in AutoDev and passes the selected target explicitly.

The provider workflows are also dispatchable from AutoDev. A new PR's provider request includes the target repository and PR number, so the agent invocation does not depend on workflows being installed in the target repository.

## Adding a repository

1. Register the authorized target (for example `your-org/example`) in `config/workspaces.json` and add `{ "workspaceId": "your-org/example", "weight": 1 }` to `repositories`.
2. Grant the AutoDev `GH_USER_TOKEN` write access to that repository.
3. Confirm the target's actual default branch and use the canonical configured/discovered branch; the current workflow may require an explicit `base_branch` override when it differs from `main`.
4. Run `pnpm test` and manually dispatch one small workflow with the target repository before enabling a larger weight.

## AutoDev toolchain

AutoDev's checks and validation profile use the `pnpm@12.29.0` version pinned
in the root `package.json`, the committed `pnpm-lock.yaml`, and a pnpm-managed
Node runtime. The current generic target runner also requires pnpm for JavaScript
targets. This is a portability gap, not a target requirement: approved consumer
profiles must resolve their own package manager and validation tools without
changing AutoDev's managed pnpm toolchain or bypassing confinement. Unsupported
tooling fails explicitly.

## CI provider tool versions

The reusable `agent-invoke.yml` workflow loads provider CLI package versions from
`.github/ci/provider-tools.json`. Provider workflows reference the exported
manifest variables rather than `pnpm dlx ...@latest`, so a provider upgrade is a
reviewed AutoDev policy change instead of an implicit supply-chain change on the
next scheduled run.

## Canonical CI execution entrypoint

Provider-specific workflow files select the provider and any provider-specific
setup policy only. Execution is centralized in
`scripts/run-ci-provider.sh`, invoked by `agent-invoke.yml`; arbitrary
provider command strings are not accepted by the reusable workflow. This keeps
retry, checkout, prompt, push, and provider-command boundaries in one control
path while retaining provider-specific CLI flags inside the canonical runner.
