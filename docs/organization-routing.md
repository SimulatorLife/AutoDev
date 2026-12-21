# GitHub repository and scheduler routing

The [canonical GitHub target](autodev-console-target-state.md#github) governs this runbook. GitHub automation distinguishes the distribution repository (`AUTODEV_DISTRIBUTION_REPOSITORY`), consumer-selected workflow/policy host (`AUTODEV_POLICY_REPOSITORY` / `github.repository`), target repository (`target_repository`), execution runner (`AUTODEV_RUNNER_LABEL`, default `ubuntu-latest`), and authorized execution identity (`GH_USER_TOKEN`).

Local installations read persistent `workspaces.json` and `weights.json` from `$AUTODEV_HOME/config/`, falling back to checkout paths. GitHub Actions reads user-specific target workspaces and scheduled repository weights from the policy host's repository or organization Actions variables. AutoDev's checked-in defaults contain no consumer repository identities.

## GitHub Actions variables

Set these under the policy host's **Settings → Secrets and variables → Actions → Variables**. Repository variables are simplest; organization variables also work when scoped to the policy repository. These values are configuration, not credentials, so use Variables rather than Secrets.

- `AUTODEV_WORKSPACES_JSON`: the complete `autodev-workspaces-v1` catalog document for this Actions installation. When set, it replaces `config/workspaces.json` for GitHub workflow operations. Each workspace names its base branch, enablement, role scope, and validation profile.
- `AUTODEV_SCHEDULED_REPOSITORIES_JSON`: the scheduled target list and relative weights. Every ID must also occur in `AUTODEV_WORKSPACES_JSON` or the checked-in catalog. An omitted or empty value schedules no repositories; malformed or mismatched configuration fails with an actionable error.
- `AUTODEV_TARGET_AUTOMERGE_ENABLED`: optional `true`/`false` override for the scheduled target auto-merge job. The shared default stays disabled; set this to `true` only on a policy host that wants AutoDev to merge eligible agent PRs after checks pass.

Replace the example identity with repositories authorized for your installation.

Set `AUTODEV_WORKSPACES_JSON` to this complete JSON document:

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
  ]
}
```

Set `AUTODEV_SCHEDULED_REPOSITORIES_JSON` to:

```json
[
  { "workspaceId": "your-org/example", "weight": 1 }
]
```

The workspace variable uses the same schema and validation rules as `config/workspaces.json`; it is a complete catalog, not a partial patch. Keep the checked-in catalog and `.github/workflows/weights.json` organization-neutral. The weights file continues to own agent, prompt, and managed-job policy; scheduled repository weights for GitHub Actions come from the variable above.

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
