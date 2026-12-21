# GitHub repository and scheduler routing

The [canonical GitHub target](autodev-console-target-state.md#github) governs this runbook. GitHub automation distinguishes the distribution repository (`AUTODEV_DISTRIBUTION_REPOSITORY`), consumer-selected workflow/policy host (`AUTODEV_POLICY_REPOSITORY` / `github.repository`), target repository (`target_repository`), execution runner (`AUTODEV_RUNNER_LABEL`, default `ubuntu-latest`), and authorized execution identity (`GH_USER_TOKEN`).

Local installations read persistent `workspaces.json` and `weights.json` from `$AUTODEV_HOME/config/`, falling back to checkout paths. GitHub Actions reads user-specific target workspaces and scheduled repository weights from one `AUTODEV_WORKSPACES_JSON` variable on the policy host. AutoDev's checked-in defaults contain no consumer repository identities.

## GitHub Actions setup

Keep consumer repository names out of AutoDev's checked-in catalog and shared policy. Configure them on the repository that hosts and dispatches the workflows (the policy host).

1. In the policy host, open **Settings → Secrets and variables → Actions → Variables**.
2. Choose **New repository variable**. Name it `AUTODEV_WORKSPACES_JSON` and paste the complete document below.
3. If several policy hosts should share one catalog, create an organization Actions variable instead and restrict its repository access to those policy hosts.
4. Add `GH_USER_TOKEN` separately under **Settings → Secrets and variables → Actions → Secrets**. It must be authorized for each configured target.
5. Leave `AUTODEV_TARGET_AUTOMERGE_ENABLED` unset or set it to `false` unless the policy host should automatically merge agent PRs after successful checks.

Actions variables hold configuration and are not secrets. The PAT is a secret and must never appear in the JSON value.

```json
{
  "schema": "autodev-workspaces-v1",
  "workspaces": [
    {
      "id": "your-org/example",
      "baseBranch": "main",
      "enabled": true,
      "agentRoles": null,
      "validationProfile": "pnpm-node-unit"
    }
  ],
  "scheduledRepositories": [
    { "workspaceId": "your-org/example", "weight": 1 }
  ]
}
```

Use the target's actual default branch. Choose a validation profile from `.github/ci/validation-profiles.json`. Every `scheduledRepositories[].workspaceId` must exactly match a workspace ID. A workspace omitted from that array remains available to target-aware workflows but is excluded from scheduled work and target auto-merge scans. Set `scheduledRepositories` to an empty array when scheduling is not wanted.

The variable replaces the full catalog for hosted workflow operations; it is not merged with the checked-in catalog. Shared `.github/workflows/weights.json` continues to own agent, prompt, and managed-job policy. No consumer repository IDs need to be committed to the AutoDev distribution.

For an existing two-variable setup, copy the old scheduled-repository array into `scheduledRepositories` in `AUTODEV_WORKSPACES_JSON`. Keep `AUTODEV_SCHEDULED_REPOSITORIES_JSON` until the updated workflows are deployed; then delete it.

## Adding a repository

1. Add its workspace record to the policy host's `AUTODEV_WORKSPACES_JSON` variable. Add a matching `scheduledRepositories` record with a positive relative weight only if it should receive scheduled work.
2. Grant the `GH_USER_TOKEN` secret access to that repository.
3. Confirm the target's actual default branch and choose a matching validation profile.
4. Manually dispatch one small workflow for the target before increasing its relative weight.

## Scheduler behavior

A scheduled candidate has effective weight:

```text
repository.weight × prompt.weight × agent.weight
```

Agent cadence and category/complexity eligibility are applied before the weighted cycle is built. Scheduled prompts are repository-agnostic and live in AutoDev; repository-specific prompts are selected through `run-prompt.yml` by choosing their owning repository. Selection is deterministic for a given scheduler run number, which makes routing auditable. The cron in `.github/workflows/_scheduler.yml` defines a shared scheduling tick, not a separate schedule for each repository. Agent cadence is measured in scheduler run-number ticks. Repository weights are relative selection inputs, not guaranteed execution intervals; eligibility also depends on prompt and agent policy.

After an agent updates a PR, `agent-invoke.yml` dispatches exact-head target validation. A failed validation posts a follow-up mention and, for supported AutoDev providers, dispatches another run on the same PR with the failure summary and workflow link. AutoDev deduplicates follow-ups by PR head SHA, so a new fix commit can trigger another validation and follow-up without repeating work on the same failing commit.

Target auto-merge scans only positive-weight scheduled workspaces and agent PRs. It requires successful exact-head validation/check evidence and remains disabled unless the policy host explicitly sets `AUTODEV_TARGET_AUTOMERGE_ENABLED=true`.

## PAT boundary

The workflow repository is the policy/control plane, not the code being changed. Every target-aware workflow receives `target_repository`, validates that `GH_USER_TOKEN` can push there, and checks out that repository with the PAT. The scheduler dispatches workflow runs in AutoDev and passes the selected target explicitly.

Provider workflows are also dispatchable from AutoDev. A provider request includes the target repository and PR number, so the agent invocation does not depend on workflows being installed in the target repository.

## Adding a repository

1. Add the workspace record to the policy host's `AUTODEV_WORKSPACES_JSON` Actions variable and add its positive schedule weight to `AUTODEV_SCHEDULED_REPOSITORIES_JSON` if it should receive scheduled work.
2. Grant the AutoDev `GH_USER_TOKEN` write access to that repository.
3. Confirm the target's actual default branch and choose a matching validation profile.
4. Manually dispatch one small workflow for the target before increasing its relative weight.

## AutoDev toolchain

AutoDev's checks and validation profile use the pnpm version pinned in the root `package.json`, the committed `pnpm-lock.yaml`, and a pnpm-managed Node runtime. Target profiles resolve their own package manager and validation tools without changing AutoDev's managed toolchain or bypassing confinement. Unsupported tooling fails explicitly.

## CI provider tool versions

The reusable `agent-invoke.yml` workflow loads provider CLI package versions from `.github/ci/provider-tools.json`. Provider workflows reference the exported manifest variables rather than `pnpm dlx ...@latest`, so a provider upgrade is a reviewed AutoDev policy change instead of an implicit supply-chain change on the next scheduled run.

## Canonical CI execution entrypoint

Provider-specific workflow files select the provider and any provider-specific setup policy only. Execution is centralized in `scripts/run-ci-provider.sh`, invoked by `agent-invoke.yml`; arbitrary provider command strings are not accepted by the reusable workflow. This keeps retry, checkout, prompt, push, and provider-command boundaries in one control path while retaining provider-specific CLI flags inside the canonical runner.
